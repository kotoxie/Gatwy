// IronRDP 0.9 takes the account only through its credentials callback, as { username, password, domain }.

export interface RdpCredentials {
  username: string;
  password: string;
  domain?: string;
}

/**
 * Split a DOMAIN\user entry into its parts, as IronRDP asks. A UPN or Microsoft account address
 * (user@example.com) stays whole in the username: its suffix is not a Windows domain.
 */
export function toRdpCredentials(username: string, password: string): RdpCredentials {
  const backslash = username.indexOf('\\');
  if (backslash > 0) {
    return { username: username.slice(backslash + 1), password, domain: username.slice(0, backslash) };
  }
  return { username, password };
}

/** IronRDP treats an empty username or password as a logon failure, so either must be asked for. */
export function needsCredentialPrompt(username: string, password: string): boolean {
  return username.trim() === '' || password === '';
}
