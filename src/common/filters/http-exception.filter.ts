import { ExceptionFilter, Catch, ArgumentsHost, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Request, Response } from 'express';

function isMalformedInput(e: unknown): boolean {
  const x = e as { code?: string; driverError?: { code?: string }; meta?: { code?: string }; message?: string } | null;
  if (!x) return false;
  if (x.code === '22P02' || x.driverError?.code === '22P02' || x.meta?.code === '22P02') return true;
  if (x.code === 'P2023') return true;
  return /invalid input syntax for type uuid|Error creating UUID|invalid length: expected length 32/i.test(String(x.message ?? ''));
}

@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name);
  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    // A malformed id in the URL or body ("not-a-uuid") is the caller's
    // mistake, not a server fault (QA R63, WP3.10): Postgres 22P02 through
    // TypeORM / raw SQL, or Prisma P2023, answer 400 instead of 500.
    const badInput = !(exception instanceof HttpException) && isMalformedInput(exception);
    const status = exception instanceof HttpException ? exception.getStatus() : badInput ? HttpStatus.BAD_REQUEST : HttpStatus.INTERNAL_SERVER_ERROR;
    const message = exception instanceof HttpException
      ? exception.getResponse()
      : badInput ? 'Invalid id or value in the request — check the link and try again.' : 'Internal server error';
    if (!(exception instanceof HttpException) && exception instanceof Error) {
      this.logger.error(`${request.method} ${request.url} → ${status}: ${exception.message}`, exception.stack);
    } else {
      this.logger.error(`${request.method} ${request.url} → ${status}: ${JSON.stringify(message)}`);
    }
    response.status(status).json({ statusCode: status, timestamp: new Date().toISOString(), path: request.url, message });
  }
}
