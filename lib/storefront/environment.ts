import { FlowError } from './core';

// Preview branches can contain copies of real bookings and outbox rows.
export function isStorefrontPreview() {
  return process.env.VERCEL_ENV === 'preview';
}

export function requireLiveDelivery() {
  if (isStorefrontPreview()) {
    throw new FlowError('Email and booking operations are disabled in preview.', 503);
  }
}
