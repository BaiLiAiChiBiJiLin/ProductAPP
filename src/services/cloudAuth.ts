import { isTauri } from '@tauri-apps/api/core'
import * as backend from './backend'
import { clearCloudRegistration } from './cloudRegistration'

export const ADMIN_PASSPHRASE_REQUIRED_PREFIX = 'ADMIN_PASSPHRASE_REQUIRED:'

export type CloudUserProfile = {
  id?: string
  name?: string
  isAdmin: boolean
}

export function isAdminPassphraseRequired(error: unknown): boolean {
  return String(error ?? '').includes(ADMIN_PASSPHRASE_REQUIRED_PREFIX)
}

export function formatCloudAuthError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? '')
  const index = raw.indexOf(ADMIN_PASSPHRASE_REQUIRED_PREFIX)
  if (index >= 0) {
    return raw.slice(index + ADMIN_PASSPHRASE_REQUIRED_PREFIX.length).trim()
  }
  return raw.replace(/^Error:\s*/i, '').trim()
}

export async function getCloudUserProfile(userName?: string): Promise<CloudUserProfile> {
  if (!isTauri()) return { isAdmin: false }
  try {
    const mode = await backend.storageMode()
    if (!mode.shared) return { isAdmin: false }
    if (typeof backend.invoke !== 'function') return { isAdmin: false }
    const profile = await backend.invoke<CloudUserProfile>(
      'get_cloud_user_profile',
      userName ? { userName } : {},
    )
    return {
      id: profile?.id,
      name: profile?.name,
      isAdmin: Boolean(profile?.isAdmin),
    }
  } catch {
    return { isAdmin: false }
  }
}

export async function logoutCloudUser(): Promise<void> {
  localStorage.removeItem('printflow-account-name')
  if (!isTauri()) return
  const mode = await backend.storageMode()
  clearCloudRegistration(mode)
  if (mode.shared && typeof backend.invoke === 'function') {
    await backend.invoke('logout_shared_user')
  }
}
