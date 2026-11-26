import { BadRequestException, PipeTransform } from '@nestjs/common';
import type { ZodType } from 'zod';

/** Validates a body/query with a shared zod schema and returns field errors keyed by dotted path. */
export class ZodPipe<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: ZodType<T>) {}

  transform(value: unknown): T {
    const r = this.schema.safeParse(value);
    if (r.success) return r.data;
    const fieldErrors: Record<string, string[]> = {};
    for (const issue of r.error.issues) {
      const key = issue.path.join('.') || '_form';
      (fieldErrors[key] ??= []).push(issue.message);
    }
    throw new BadRequestException({
      code: 'VALIDATION',
      message: 'Please correct the highlighted fields',
      fieldErrors,
    });
  }
}
