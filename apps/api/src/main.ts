import 'reflect-metadata';

import { NestFactory } from '@nestjs/core';
import {
  FastifyAdapter,
  type NestFastifyApplication,
} from '@nestjs/platform-fastify';

import { AppModule } from './app.module.js';
import { configureApplication } from './platform/configure-application.js';
import { assertSupportedNodeVersion } from './platform/node-version.js';

export async function bootstrap(): Promise<void> {
  assertSupportedNodeVersion();
  const application = await NestFactory.create<NestFastifyApplication>(
    AppModule,
    new FastifyAdapter({ trustProxy: false }),
  );
  configureApplication(application);

  const port = Number.parseInt(process.env.API_PORT ?? '3001', 10);
  await application.listen(port, '0.0.0.0');
}

if (process.env.NODE_ENV !== 'test') {
  await bootstrap();
}
