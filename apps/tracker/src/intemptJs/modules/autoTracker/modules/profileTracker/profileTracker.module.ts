import {
  getCookie,
  localProfileIdCookie,
  removeCookie,
  setCookie,
} from '../../../../../shared/storageHandler.ts';
import { generateId } from '../../../../../shared/shared.utils.ts';

type ProfileIdCookie = { profileId: string } | null;

export class ProfileTrackerModule {
  private readonly idType = 'prof';

  private readonly profileId = 'profileId';
  /**
   * Duration of the cookie in milliseconds 30 days
   * */
  private readonly expiration: number;
  constructor() {
    const millisecondsPerSecond = 1000;
    const secondsPerMinute = 60;
    const minutesPerHour = 60;
    const hoursPerDay = 24;
    const days = 365;
    const years = 3;

    this.expiration =
      millisecondsPerSecond *
      secondsPerMinute *
      minutesPerHour *
      hoursPerDay *
      days *
      years;
    this.handleProfileId();
  }

  refresh() {
    return this._initProfileId();
  }

  forget(): void {
    removeCookie(this.profileId, window.location.hostname);
  }

  getId() {
    const result = this.handleProfileId();

    return result[this.profileId];
    // return '';
  }

  /**
   * Set or Update the profileId cookie,
   * @return { profileId: string }
   * */
  handleProfileId() {
    const existingProfileId = (getCookie(this.profileId) ??
      localProfileIdCookie()) as ProfileIdCookie;

    return existingProfileId ? existingProfileId : this._initProfileId();
  }

  /**
   * Initialize a new profileId cookie with expiration date
   * @return {profileId: string}
   * */
  private _initProfileId() {
    return setCookie({
      name: this.profileId,
      value: generateId(this.idType),
      path: '/',
      expiration: this.expiration,
      domain: window.location.hostname,
    });
  }
}
