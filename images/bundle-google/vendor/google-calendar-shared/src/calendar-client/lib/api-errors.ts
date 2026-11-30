/**
 * Structured error handling for Google Calendar API errors
 */

export function handleApiError(
  status: number,
  operation: string,
  resourceId?: string,
  googleMessage?: string
): never {
  if (status === 401) {
    throw new Error(
      'Service account authentication failed. Verify the credentials and domain-wide delegation.'
    );
  }

  if (status === 403) {
    throw new Error(
      'Permission denied. Ensure calendar scope is granted in Google Workspace Admin Console.'
    );
  }

  if (status === 404) {
    const resource = resourceId ? `: ${resourceId}` : '';
    throw new Error(`Calendar resource not found${resource}`);
  }

  if (status === 429) {
    throw new Error('Google Calendar API rate limit exceeded. Please try again later.');
  }

  if (status === 400) {
    const detail = googleMessage
      ? ` Google said: ${googleMessage}`
      : ' Check the request parameters.';
    throw new Error(`Bad request while ${operation}.${detail}`);
  }

  if (status === 410) {
    throw new Error('Calendar sync token expired. The sync state is no longer valid.');
  }

  throw new Error(`Google Calendar API error while ${operation}: HTTP ${status}`);
}

/** Google's own `error.message` from a failed response body, if it has one. */
export async function googleErrorMessage(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as { error?: { message?: unknown } };
    const message = body?.error?.message;
    return typeof message === 'string' && message.trim() ? message.trim().slice(0, 500) : undefined;
  } catch {
    return undefined;
  }
}
