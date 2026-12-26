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
