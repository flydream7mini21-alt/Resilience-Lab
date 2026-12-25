import { renameSync } from 'node:fs';
import { resolve } from 'node:path';

const dist = resolve('dist');
renameSync(resolve(dist, 'index.html'), resolve(dist, 'resilience-lab.html'));
