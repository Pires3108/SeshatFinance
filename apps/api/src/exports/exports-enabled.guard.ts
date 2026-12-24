import {
  type CanActivate,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { readExportConfiguration } from '@seshat/database';

/**
 * Runs before authentication. While exports are off every route answers as if
 * it did not exist, so nothing about the feature or an export is revealed.
 */
@Injectable()
export class ExportsEnabledGuard implements CanActivate {
  public canActivate(): boolean {
    const { status } = readExportConfiguration(process.env);
    if (status === 'disabled') throw new NotFoundException();
    if (status === 'invalid') throw new ServiceUnavailableException();
    return true;
  }
}
