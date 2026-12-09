import {
  ConsentParams,
  GroupParams,
  IdentifyParams,
  RecordParams,
  TrackParams,
} from '../types/intemptJs.types.ts';
import { isShortToken } from '../../modification/shared/sourceAuth.ts';

export class IntemptJsGuard {
  private readonly _forbiddenEventNames: string[] = [
    'auto-track',
    'view page',
    'leave page',
    'change on',
    'click on',
    'submit on',
    'identify',
    'consent',
  ];

  // `unknown`: this is the SDK's outermost entry point, called with whatever a snippet or a direct
  // constructor passed, so it must not assume an object at all.
  // D-25: a missing credential must fail at init, not as a 401 the customer sees only in the
  // network tab. The only credential is the short source token (C-7.2b); a JWT, a write key or the
  // old organization/project/source fields are refused (plan 110).
  isValidConfig(params: unknown) {
    const config = (params ?? {}) as Record<string, unknown>;
    if (!isShortToken(config.token as string)) {
      throw new Error(
        'IntemptJs initialization failed: All config fields must be provided.',
      );
    }

    return true;
  }

  isConsentValid(params: ConsentParams): params is ConsentParams {
    if (
      params === undefined ||
      params === null ||
      Object.keys(params).length === 0
    ) {
      throw new Error("Parameters for the 'consent' method are required.");
    }

    if (params.action === undefined || params.action === null) {
      throw new Error('Consent parameters are invalid: action is required.');
    }
    if (params.action !== 'reject' && params.action !== 'accept') {
      throw new Error(
        'Consent parameters are invalid: action should be either "reject" or "accept".',
      );
    }
    if (
      typeof params.validUntil !== 'number' ||
      !Number.isFinite(params.validUntil) ||
      params.validUntil <= 0
    ) {
      throw new Error(
        'Consent parameters are invalid: validUntil must be a positive epoch-milliseconds number.',
      );
    }
    return true;
  }

  isIdentifyValid(params: IdentifyParams) {
    if (
      params === undefined ||
      params === null ||
      Object.keys(params).length === 0
    ) {
      throw new Error("Parameters for the 'identify' method are required.");
    }

    if (
      params.eventTitle &&
      this._forbiddenEventNames.includes(params.eventTitle.toLowerCase())
    ) {
      throw new Error(`The '${params.eventTitle}' event title is forbidden`);
    }

    if (!params.userId) {
      throw new Error("Identify parameters are invalid: 'userId' is required.");
    }

    if (!params.eventTitle && params.userAttributes) {
      throw new Error(
        "Identify parameters are invalid: set 'eventTitle' to use 'userAttributes'.",
      );
    }
    return true;
  }

  isGroupValid(params: GroupParams) {
    if (
      params === undefined ||
      params === null ||
      Object.keys(params).length === 0
    ) {
      throw new Error("Parameters for the 'group' method are required.");
    }
    if (
      params.eventTitle &&
      this._forbiddenEventNames.includes(params.eventTitle.toLowerCase())
    ) {
      throw new Error(`The '${params.eventTitle}' event title is forbidden`);
    }

    if (!params.accountId) {
      throw new Error("Group parameters are invalid: 'accountId' is required.");
    }

    if (!params.eventTitle && params.accountAttributes) {
      throw new Error(
        "Group parameters are invalid: set 'eventTitle' to use 'accountAttributes'.",
      );
    }

    return true;
  }

  isTrackValid(params: TrackParams) {
    if (
      params === undefined ||
      params === null ||
      Object.keys(params).length === 0
    ) {
      throw new Error("Parameters for the 'track' method are required.");
    }

    if (params.eventTitle === undefined || params.eventTitle === null) {
      throw new Error('Track parameters are invalid: eventTitle is required.');
    }

    if (this._forbiddenEventNames.includes(params.eventTitle.toLowerCase())) {
      throw new Error(`The '${params.eventTitle}' event title is forbidden`);
    }

    if (
      params.data === undefined ||
      params.data === null ||
      Object.keys(params.data).length === 0
    ) {
      throw new Error("Track parameters are invalid: 'data' can't be empty.");
    }

    return true;
  }

  isRecordValid(params: RecordParams) {
    if (
      params === undefined ||
      params === null ||
      Object.keys(params).length === 0
    ) {
      throw new Error("Parameters for the 'record' method are required.");
    }

    if (params.eventTitle === undefined || params.eventTitle === null) {
      throw new Error('Record parameters are invalid: eventTitle is required.');
    }

    if (this._forbiddenEventNames.includes(params.eventTitle.toLowerCase())) {
      throw new Error(`The '${params.eventTitle}' event title is forbidden`);
    }

    return true;
  }
}
