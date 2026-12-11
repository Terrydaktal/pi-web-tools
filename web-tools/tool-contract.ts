import { createHash } from 'node:crypto';

export const WEB_TOOL_NAMES = [
  'google_ai_search', 'fetch_webpage', 'extract_webpage_snippets', 'render_webpage',
  'web_search', 'scholarly_search', 'lookup_web_archive',
] as const;
export const SEARCH_KINDS = ['web', 'news', 'images'] as const;
export const SCHOLAR_PROVIDERS = ['crossref', 'arxiv', 'semantic_scholar', 'pubmed', 'open_library'] as const;
export const MAX_ARCHIVE_URLS = 50;

/** Translate restored tool selections without changing saved chat history. */
export function canonicalWebToolName(name: string): string {
  switch (name) {
    case 'search': return 'google_ai_search';
    case 'fetch': return 'fetch_webpage';
    case 'extract': return 'extract_webpage_snippets';
    default: return name;
  }
}

export const MAX_SEARCH_QUERY_BYTES = 8192;
export const MAX_SEARCH_FOLLOW_UP_BYTES = 4096;
export const MAX_SEARCH_REQUEST_BYTES = 16384;

export type SearchRequest = {
  query?: string;
  followUp?: string;
  conversationId?: string;
  closeConversation?: boolean;
};

/** Ownership comes from Pi, never from model-provided tool arguments. */
export function searchOwnerId(ctx: any): string {
  const manager = ctx?.sessionManager;
  const id = manager?.getSessionId?.();
  const file = manager?.getSessionFile?.();
  if (typeof id !== 'string' || !id) {
    throw new Error('SEARCH_OWNER_REQUIRED: Pi did not supply a stable session identity.');
  }
  return createHash('sha256').update(JSON.stringify(['pi-google-search-v1', id,
    typeof file === 'string' ? file : ''])).digest('hex');
}

export function validateSearchRequest(value: unknown): SearchRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('SEARCH_INVALID_REQUEST: expected a search argument object.');
  }
  const input = value as Record<string, unknown>;
  const result: SearchRequest = {};
  for (const [key, limit] of [['query', MAX_SEARCH_QUERY_BYTES], ['followUp', MAX_SEARCH_FOLLOW_UP_BYTES]] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'string' || !input[key].trim()) {
      throw new Error(`SEARCH_INVALID_REQUEST: ${key} must be nonempty text.`);
    }
    const text = input[key].trim();
    if (Buffer.byteLength(text, 'utf8') > limit) {
      throw new Error(`SEARCH_INVALID_REQUEST: ${key} exceeds ${limit} UTF-8 bytes.`);
    }
    result[key] = text;
  }
  if (input.conversationId !== undefined) {
    if (typeof input.conversationId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(input.conversationId)) {
      throw new Error('SEARCH_INVALID_REQUEST: conversationId must be a returned opaque handle.');
    }
    result.conversationId = input.conversationId;
  }
  if (input.closeConversation !== undefined) {
    if (typeof input.closeConversation !== 'boolean') {
      throw new Error('SEARCH_INVALID_REQUEST: closeConversation must be boolean.');
    }
    if (input.closeConversation) result.closeConversation = true;
  }
  if (result.conversationId && result.query) {
    throw new Error('SEARCH_INVALID_REQUEST: use followUp with a conversationId; query starts a new conversation.');
  }
  if (!result.conversationId && !result.query) {
    throw new Error('SEARCH_INVALID_REQUEST: supply query for a new search, or conversationId for an existing one.');
  }
  if (result.closeConversation && (!result.conversationId || result.query || result.followUp)) {
    throw new Error('SEARCH_INVALID_REQUEST: closing requires only conversationId and closeConversation.');
  }
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > MAX_SEARCH_REQUEST_BYTES - 256) {
    throw new Error('SEARCH_INVALID_REQUEST: combined request exceeds the UTF-8 transport limit.');
  }
  return result;
}
