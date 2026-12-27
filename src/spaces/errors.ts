/** Why a git host, or one repository, could not be read. The site turns the code into a sentence. */
export type SourceProblem =
  /** Not the address of a group or a repository on that host. */
  | 'ADDRESS_INVALID'
  /** The address leads to a private network, which this server does not read. */
  | 'ADDRESS_NOT_PUBLIC'
  | 'HOST_UNREACHABLE'
  /** The host answered something that cannot be used. */
  | 'HOST_ERROR'
  /** Wrong, expired or revoked key. */
  | 'KEY_REFUSED'
  /** The key could change the repositories: Agenteca only takes keys that read. */
  | 'KEY_CAN_WRITE'
  /** The key is right but does not allow listing or copying the repositories. */
  | 'KEY_MISSING_RIGHT'
  /** The key kept on this server cannot be opened any more (its secret has changed). */
  | 'KEY_LOST'
  /** Nothing at this address, or nothing this key can see: hosts give the same answer. */
  | 'SOURCE_NOT_FOUND'
  /** GitHub did not confirm who someone is. */
  | 'GITHUB_REFUSED'
  /** This server no longer links GitHub. */
  | 'GITHUB_OFF'
  /** The person who linked it no longer administers it on GitHub, or no longer manages the space. */
  | 'PERSON_LOST'
  /** The GitHub App was taken off the account. */
  | 'APP_REMOVED'
  /** The account has put the GitHub App on hold. */
  | 'APP_SUSPENDED'
  /** The account no longer shares this repository with the GitHub App. */
  | 'NOT_SHARED'
  | 'REPOSITORY_TOO_LARGE'
  | 'REPOSITORY_UNREADABLE';

export class SourceError extends Error {
  constructor(
    readonly code: SourceProblem,
    message: string,
  ) {
    super(message);
  }
}
