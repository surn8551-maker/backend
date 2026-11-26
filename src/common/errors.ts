import { HttpException } from '@nestjs/common';

/**
 * Throw a business error with a stable machine-readable code that the web maps to UI states.
 * Example: throw appError(409, 'ITEMS_UNAVAILABLE', 'Some items just sold out', { unavailableItemIds })
 */
export function appError(
  status: number,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): HttpException {
  return new HttpException({ code, message, ...extra }, status);
}

export const notFound = (what = 'Resource') => appError(404, 'NOT_FOUND', `${what} not found`);
