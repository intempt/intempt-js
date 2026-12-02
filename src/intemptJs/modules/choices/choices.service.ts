import {
  Choice,
  ChoicesParams,
  FetchChoicesData,
  MergedChoices,
  SetChoicesData,
  StoredData,
} from '../../types/choices.types.ts';
import { ChoicesRequestModel } from './models/choicesRequest.model.ts';
import { AuthRequest } from '../../models/auth.model.ts';
import { AuthConfig, IntemptVariables } from '../../types/intemptJs.types.ts';
import { localStorageCache } from '../../../shared/storageHandler.ts';
import { detectDevice } from '../../../shared/shared.utils.ts';
import { EnvConfig } from '../../../shared/envConfig.ts';

import { createLogger } from '../../../shared/logger/logger.ts';
import { authorizationHeader } from '../../../modification/shared/sourceAuth.ts';

const log = createLogger('ChoicesService');

export const ChoicesService = {
  get _api() {
    return EnvConfig.getApi();
  },

  choicesDataGuard: function (data: { choices: unknown[] }): Choice[] {
    if (
      !data ||
      !data.choices ||
      !Array.isArray(data.choices) ||
      data.choices.length === 0
    ) {
      log.debug(
        'response or first element of choices array is null, undefined, or not an array with at least one element',
      );

      return [];
    }

    const choices = data.choices as Array<{
      changes?: Choice[];
      mergedChanges?: MergedChoices[];
    }>;

    return choices.reduce((acc, item) => {
      // D-6: one malformed choice (e.g. missing/non-array `changes`) must not
      // discard every other choice in the response — the visitor still gets
      // whatever DID parse. Isolated per item rather than per field.
      try {
        if (item && Array.isArray(item.changes)) {
          acc.push(...item.changes);
        } else {
          log.warn(
            'a choice item has no `changes` array — skipping that choice',
            item,
          );
        }
        // if (item && Array.isArray(item.mergedChanges) && item.mergedChanges.length > 0) {
        //   acc.push(...item.mergedChanges);
        // }
        // else if (item && !item.mergedChanges && Array.isArray(item.changes) && item.changes.length > 0) {
        //   const activeChanges = item.changes.filter((change: Choice) => change.active);
        //   acc.push(...activeChanges);
        // }
        // else {
        //   console.log("Either 'changes' or 'mergedChanges' in an item of data is null, undefined, or empty.");
        // }
      } catch (error) {
        log.warn('failed to process a choice item — skipping that choice', {
          item,
          error,
        });
      }

      return acc;
    }, [] as Choice[]);
  },

  getIntemptSessionVariables: function (
    config: ChoicesParams,
  ): IntemptVariables {
    const { profileId, sessionId } = config;
    const orgName = config.organization;
    const project = config.project;
    const sourceId = config.sourceId;
    const url = location.href;
    // Shared with `choose-api` (`IntemptJs._chooseOrEmpty`) rather than duplicated. Both
    // endpoints filter the same `experience_outbox` rows on this value, so two detections that
    // disagree serve the same visitor differently by channel. `choose-web` sends the uppercase
    // form; the decision is identical.
    const device = detectDevice().toUpperCase();
    const [username, password] = config.writeKey
      ? config.writeKey.split('.')
      : [null, null];

    return {
      orgName,
      project,
      sourceId,
      profileId,
      sessionId,
      device,
      username,
      password,
      ...(config.token ? { token: config.token } : {}),
      url,
    };
  },

  getChoices: async function (
    config: ChoicesParams,
    onLateFresh?: (changes: Choice[]) => void,
  ): Promise<Choice[]> {
    /**
     * Get variables stored in SessionStorage
     * */
    try {
      const {
        orgName,
        project,
        sourceId,
        profileId,
        sessionId,
        device,
        username,
        password,
        token,
        url,
      } = this.getIntemptSessionVariables(config);

      /**
       * Return an empty array if the credentials not found
       * */
      if (!token && (!username || !password)) {
        log.error('credentials not found');
        return [];
      }

      let productId = undefined;
      if (config.shopify) {
        productId = await this.handleShopifyProductId();
      } else if (config.magento) {
        productId = await this.handleMagentoProductId();
      }

      if (productId) {
        localStorageCache.set('productId', productId);
      } else {
        localStorageCache.remove('productId');
      }

      const changesRequest = new ChoicesRequestModel({
        sourceId,
        profileId,
        url,
        device,
        sessionId,
        productId,
      });
      const authRequest = new AuthRequest({
        username: username ?? '',
        password: password ?? '',
        token,
      });

      return this.getChoicesData({
        changesRequest,
        authRequest,
        orgName,
        project,
        apiBaseUrl: config.apiBaseUrl,
        onLateFresh,
      });
    } catch (error) {
      log.error('getChoices failed', error);
      return [];
    }
  },

  getChoicesData: async function (args: FetchChoicesData): Promise<Choice[]> {
    const {
      changesRequest,
      orgName,
      project,
      authRequest,
      apiBaseUrl,
      onLateFresh,
    } = args;
    const url = `${orgName}/projects/${project}/optimization/choose-web`;
    const key = `changes_${window.location.pathname}`;

    /**
     * Http Call to get The Change
     * Wait 320ms and Set Experiment Data in localStorage,
     * */
    const fresh = await this.setChangesData({
      key,
      url,
      body: changesRequest,
      auth_config: authRequest,
      apiBaseUrl,
      onLateFresh,
    });

    // `localStorageCache.get` is typed `unknown`, not `any`, so this cast is a
    // decision rather than an accident: the value came out of localStorage, where
    // any page script — or an older bundle — could have written anything. Narrow
    // by checking the one field we read, and treat every other shape as "no
    // changes" rather than letting `undefined.map` throw inside the render path.
    const stored = localStorageCache.get(key);
    const changes = (stored as StoredData)?.changes;

    if (!Array.isArray(changes)) return [];

    // INT-2483: custom JS runs only when it arrived in THIS page load's
    // `choose-web` response. When the response was late or failed, the changes
    // come from localStorage, which any script on the host page can write — so a
    // single XSS could plant `js` that then runs on every later visit. Cached
    // changes are still applied (HTML/styles), but their `js` is dropped.
    return fresh ? changes : this.stripCachedJs(changes);
  },

  stripCachedJs: function (changes: Choice[]): Choice[] {
    let stripped = 0;
    const result = changes.map((change) => {
      if (
        change &&
        typeof change === 'object' &&
        (change as { js?: unknown }).js !== undefined
      ) {
        stripped++;
        return { ...change, js: undefined } as Choice;
      }
      return change;
    });
    if (stripped > 0) {
      log.debug(
        `applying cached changes without custom JS (${stripped} dropped); it runs only from a fresh choose-web response`,
      );
    }
    return result;
  },

  setChangesData: async function ({
    key,
    url,
    body,
    auth_config,
    apiBaseUrl,
    onLateFresh,
  }: SetChoicesData): Promise<boolean> {
    // Resolves `true` only when a usable `choose-web` response arrived within
    // `responseMaxTime` and was written to the cache — i.e. the cache now holds
    // server-fresh changes. Timeout, failure or a malformed body → `false`.
    const responseMaxTime = 320;
    let timedOut = false;
    try {
      // D-22: an `async` function passed as a Promise executor never calls
      // `reject` on throw — the executor's own returned (rejected) promise is
      // discarded, so the throw was swallowed and `changesPromise` hung
      // forever instead of surfacing to this `catch`. An async IIFE returns a
      // real promise that rejects like any other.
      const changesPromise = (async (): Promise<boolean> => {
        const data = await this.fetchChoices(
          url,
          body,
          auth_config.auth,
          apiBaseUrl,
        );

        // INT-6060 item 2: only a 2xx carrying a `choices` array may replace
        // the cache. A failure (`null`) or a malformed body leaves the last good
        // changes in place instead of stamping "no changes" over them. An empty
        // `choices` array is a real answer (experience turned off) and is written.
        if (!data || !Array.isArray((data as { choices?: unknown }).choices)) {
          log.warn('choose-web returned no usable response; cache kept');
          return false;
        }

        const changes = this.choicesDataGuard(data);
        localStorageCache.set(key, { changes });
        // Ro-bot impact:F1: the page already applied the cache with js stripped; this
        // response is server-fresh, so its js may run now (ChoicesModule matches it).
        if (timedOut) onLateFresh?.(changes);
        return true;
      })();
      const timeoutPromise = new Promise<boolean>((resolve) =>
        setTimeout(() => {
          timedOut = true;
          resolve(false);
        }, responseMaxTime),
      );

      return await Promise.race([timeoutPromise, changesPromise]);
    } catch (error) {
      // The existing cache is left untouched: a failure is not "no changes".
      log.error('setChangesData failed', error);
      return false;
    }
  },

  fetchChoices: async function (
    path: string,
    body: ChoicesRequestModel,
    auth: AuthConfig,
    apiBaseUrl?: string,
  ): Promise<{ choices: unknown[] } | null> {
    // Returns `null` on any failure (non-2xx, network, non-JSON body) so the
    // caller can tell "the request failed" apart from "the server says there
    // are no changes" (INT-6060 item 2).
    try {
      const { username, password, token } = auth;

      const requestURL = `${apiBaseUrl ?? this._api}/${path}`;

      const response = await fetch(requestURL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: authorizationHeader({
            token,
            writeKey: `${username}.${password}`,
          }),
        },
        body: JSON.stringify({ ...body }),
      });

      if (!response.ok) {
        throw new Error(`HTTP error! Status: ${response.status}`);
      }

      return await response.json();
    } catch (error) {
      log.error('fetchChoices failed', error);
      return null;
    }
  },

  elementGetterByXpath({
    xPathSelector,
    xPathIndex,
  }: {
    xPathSelector: string;
    xPathIndex: number;
  }) {
    const matchingElements = document.evaluate(
      xPathSelector,
      document,
      null,
      XPathResult.ORDERED_NODE_SNAPSHOT_TYPE,
      null,
    );
    return (matchingElements.snapshotItem(xPathIndex) as Element) ?? null;
  },

  insertResultHandler({
    content,
    parentElement,
    elementToInsert,
  }: {
    content: {
      isInside?: boolean;
      isTop?: boolean;
      nextSibling?: { xPathSelector: string; xPathIndex: number };
    };
    parentElement: Element;
    elementToInsert: Element;
  }) {
    if (content.isInside) {
      if (content.isTop) {
        parentElement.prepend(elementToInsert);
      } else {
        parentElement.appendChild(elementToInsert);
      }
    } else {
      if (content.nextSibling) {
        const nextSibling = this.elementGetterByXpath(content.nextSibling);
        if (!nextSibling) {
          throw new Error('NEXT SIBLING ELEMENT NOT FOUND');
        }

        parentElement.insertBefore(elementToInsert, nextSibling);
      } else {
        parentElement.appendChild(elementToInsert);
      }
    }
  },

  handleShopifyProductId(): Promise<string | undefined> {
    return new Promise((resolve) => {
      setTimeout(() => {
        const meta = window.meta ?? window.Shopify?.meta;

        if (!meta) return resolve(undefined);

        if (meta.page?.pageType === 'product') {
          resolve(meta.product?.id?.toString());
        } else {
          resolve(undefined);
        }
      }, 320);
    });

    // const meta = window.meta ?? window.Shopify?.meta;
    // if (!meta) return undefined;
    // else if (meta.page?.pageType && meta.page?.pageType === 'product') {
    //   return  meta.product?.id?.toString();
    // }
    // else{
    //   return undefined;
    // }
  },

  handleMagentoProductId(): Promise<string | undefined> {
    return new Promise((resolve) => {
      setTimeout(() => {
        if (document.body.classList.contains('catalog-product-view')) {
          resolve(
            document
              .querySelector('[data-product-id]')
              ?.getAttribute('data-product-id') ||
              document
                .querySelector('[product-id]')
                ?.getAttribute('product-id') ||
              undefined,
          );
        } else {
          resolve(undefined);
        }
      }, 320);
    });
  },
};
