import { hash, timingSafeEqual } from 'node:crypto';

export const getSha = (text: Parameters<typeof hash>[1], length = 64) => hash('sha256', text, 'hex').slice(0, length);

const digest = (text: string) => hash('sha256', text, 'buffer');

export const isSameSecret = (given: string, secret: string) => timingSafeEqual(digest(given), digest(secret));
