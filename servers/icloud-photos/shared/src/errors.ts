/** Errors whose message is the whole caller-facing answer. */

export class UserFacingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** No session in the store: a human has never signed in, or signed out. */
export class NotSignedInError extends UserFacingError {}

/** Apple stopped honouring the trusted session; only a human with the SMS code can fix it. */
export class ReauthRequiredError extends UserFacingError {}

/** Advanced Data Protection is on and this web session cannot read the library. */
export class AdpError extends UserFacingError {}

/** Another instance holds the step this call needed; a retry in seconds succeeds. */
export class BusyError extends UserFacingError {}

export class NotFoundError extends UserFacingError {}

/** A tool argument is wrong. */
export class ArgError extends UserFacingError {}

/** A sign-in step was refused or is out of order (no pending code, expired code, wrong code). */
export class LoginStepError extends UserFacingError {}

/** A download was refused or failed. */
export class MediaError extends UserFacingError {}

/** Apple's media host did not deliver this time: the same request may work in a minute. */
export class MediaTransferError extends MediaError {}

/** A write this server will not make: a locked or shared note, a note in the wrong place. Nothing was sent. */
export class WriteRefusedError extends UserFacingError {}
