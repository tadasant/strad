// Core server exports
export {
  createMCPServer,
  FetchPetClient,
  setSharedBrowserProvider,
  loginBackoffMs,
  LOGIN_BACKOFF_BASE_MS,
  LOGIN_BACKOFF_MAX_MS,
  type SharedBrowserProvider,
  type IFetchPetClient,
  type ClientFactory,
  type CreateMCPServerOptions,
  type LoginFailedCallback,
  type LoginRecoveredCallback,
} from './server.js';

// The login form selectors, and the waiting fill they must be used with.
export {
  EMAIL_FIELD_SELECTOR,
  PASSWORD_FIELD_SELECTOR,
  fillLoginField,
  isLoginUrl,
  describeLoginPage,
  failedRequestRecorder,
  type LoginPage,
  type LoginLocator,
} from './login.js';

// Tools exports
export { createRegisterTools } from './tools.js';

// Types exports
export type {
  Claim,
  ClaimDetails,
  ClaimSubmissionData,
  ClaimSubmissionResult,
  FetchPetConfig,
} from './types.js';

// Logging exports (re-exported for convenience)
export { logServerStart, logError, logWarning, logDebug } from './logging.js';

// Attachments a remote caller can supply: inline bytes or a guarded https URL.
export {
  AttachmentError,
  MAX_INLINE_BYTES,
  MAX_URL_BYTES,
  assertFetchableUrl,
  blockedAddressReason,
  createGuardedLookup,
  decodeInline,
  downloadAttachment,
  resolveAttachments,
  safeFileName,
  localPathsAllowed,
  attachmentLabel,
  type AttachmentFile,
  type FilePayload,
  type AttachmentGet,
  type AttachmentResponse,
} from './attachments.js';
