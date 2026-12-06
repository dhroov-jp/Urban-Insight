import { requestJson } from './apiClient';

export interface AnonymousSession {
  session_id: string;
  display_id: string;
  created_at: string;
  expires_at: string;
}

export async function createAnonymousSession(signal?: AbortSignal): Promise<AnonymousSession> {
  return requestJson<AnonymousSession>('/api/anonymous-session', {
    method: 'POST',
    cache: 'no-store',
    signal,
  });
}
