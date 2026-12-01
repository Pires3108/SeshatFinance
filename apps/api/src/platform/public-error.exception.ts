import { HttpException, type HttpStatus } from '@nestjs/common';

/**
 * An HTTP error with a specific public code and pt-BR message for the error
 * envelope, for cases the client must tell apart from a generic status.
 * The code and message are fixed strings: never put user data in them.
 */
export class PublicErrorException extends HttpException {
  public constructor(
    status: HttpStatus,
    public readonly publicCode: string,
    public readonly publicMessage: string,
  ) {
    super(publicCode, status);
  }
}
