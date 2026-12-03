import { BOARD_HEADER } from '@atlasdesk/shared';

export function localHeaders(token: string, boardId?: string) {
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  if (boardId) headers.set(BOARD_HEADER, boardId);
  return headers;
}
