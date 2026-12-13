import { AuthConfig } from '../types/intemptJs.types.ts';

export class AuthRequest {
  auth: AuthConfig = undefined!;
  constructor({ username, password, token }: AuthConfig) {
    this.auth = {
      username,
      password,
      ...(token ? { token } : {}),
    };
  }
}
