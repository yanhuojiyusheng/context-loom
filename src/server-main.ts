import { listen } from './server-listen.ts';
import { serviceOptions } from './service.ts';

const options = serviceOptions();
await listen({ ...options, port: Number(new URL(options.baseUrl).port) });
