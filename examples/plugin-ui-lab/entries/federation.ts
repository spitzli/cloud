import { backupMount } from './mount';
import type { Release } from '../src/lib/lab';

declare const __BACKUP_RELEASE__: Release;
export const mount = backupMount(__BACKUP_RELEASE__);
