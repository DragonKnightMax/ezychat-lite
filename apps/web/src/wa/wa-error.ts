import { useTranslation } from 'react-i18next';

/** WhatsApp `lastError` codes the adapter sets (`WA_ERROR` in @ezychat/wa) → `admin` catalog keys. */
export const WA_ERROR_KEY = {
  qr_expired: 'whatsapp.error.qrExpired',
  version_refused: 'whatsapp.error.versionRefused',
  auth_corrupt: 'whatsapp.error.authCorrupt',
} as const;

export type WaErrorCode = keyof typeof WA_ERROR_KEY;

export function isWaErrorCode(value: string | null | undefined): value is WaErrorCode {
  return !!value && Object.hasOwn(WA_ERROR_KEY, value);
}

/** The status's last error in plain words: a known code is translated, anything else is shown as sent. */
export function useWaErrorText(): (lastError: string | null | undefined) => string | null {
  const { t } = useTranslation('admin');
  return (lastError) => {
    if (!lastError) return null;
    return isWaErrorCode(lastError) ? t(WA_ERROR_KEY[lastError]) : lastError;
  };
}

/** Stopped after unscanned QR codes: the adapter waits for a person to ask for a new one. */
export const isQrExpired = (s: { state: string; lastError: string | null } | undefined): boolean =>
  s?.state === 'disconnected' && s.lastError === 'qr_expired';
