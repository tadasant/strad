// Main exports for Gmail MCP Server

// Server and client
export {
  createMCPServer,
  createDefaultClient,
  ServiceAccountGmailClient,
  OAuth2GmailClient,
  GMAIL_SCOPES,
  GMAIL_SENDER_DISPLAY_NAME_ENV,
  type GmailClientOptions,
  type IGmailClient,
  type ClientFactory,
  type ServiceAccountCredentials,
  type CreateMCPServerOptions,
  type Draft,
} from './server.js';
export type { MimeAttachment } from './gmail-client/lib/mime-utils.js';
export {
  ATTACHMENTS_DESCRIPTION,
  MAX_ATTACHMENTS,
  MAX_TOTAL_ATTACHMENT_BYTES,
  resolveAttachments,
  type AttachmentInput,
} from './utils/attachments.js';

export {
  AttachmentUploads,
  ScopedUploads,
  UPLOAD_LIMITS,
  type UploadOutcome,
  type UploadRequest,
} from './attachment-uploads.js';

// Tools and tool groups
export {
  createRegisterTools,
  registerTools,
  parseEnabledToolGroups,
  getAvailableToolGroups,
  type ToolContext,
  type ToolGroup,
} from './tools.js';

// Logging utilities
export { logServerStart, logError, logWarning, logDebug } from './logging.js';

// Types
export type {
  Email,
  EmailListItem,
  EmailHeader,
  EmailPart,
  Label,
  Thread,
  PaginatedResponse,
} from './types.js';
