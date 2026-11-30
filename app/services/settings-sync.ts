import {
  createInitialMetadata,
  metadataFromPayload,
} from 'potber-client/services/settings-sync/clocks';
import Service from '@ember/service';
import { tracked } from '@glimmer/tracking';
import type { PersistedSavedPost } from 'potber-client/models/post';
import {
  createRecoveryKey,
  importRecoveryKey,
} from 'potber-client/services/settings-sync/crypto';
import {
  openSettingsPayload,
  sealSettingsPayload,
} from 'potber-client/services/settings-sync/envelope';
import {
  deleteDeviceKey,
  readDeviceKey,
  writeDeviceKey,
} from 'potber-client/services/settings-sync/key-storage';
import {
  deleteRemoteSettings,
  fetchRemoteSettings,
  isRevisionConflict,
  writeRemoteSettings,
  type RemoteUserConfiguration,
  type WriteUserConfiguration,
} from 'potber-client/services/settings-sync/transport';
import {
  type MergeResult,
  type SettingsSyncMetadata,
} from 'potber-client/services/settings-sync/merge';
import {
  clearSyncMetadata,
  createLocalFieldClock,
  recordLocalFieldChange,
  readOrCreateSyncMetadata,
  mergeAndStoreRemoteSettings,
  writeSyncMetadata,
} from 'potber-client/services/settings-sync/metadata-storage';
import {
  valuesFromPayload,
  type EncryptedSettingsPayload,
} from 'potber-client/services/settings-sync/payload';
import {
  BLOCKED_USERS_FIELD,
  BOARD_FAVORITES_FIELD,
  SAVED_POSTS_FIELD,
  cloneCollections,
  collectionsFromValues,
  collectionsToValues,
  emptyCollections,
  type SyncedCollections,
} from 'potber-client/services/settings-sync/collections';
import {
  mergeUnlockValues,
  syncedValuesDiffer,
  type SettingsSyncUnlockSource,
} from 'potber-client/services/settings-sync/recovery-merge';
import {
  preferenceFieldKey,
  preferencesFromSyncValues,
  preferencesToSyncValues,
} from 'potber-client/services/settings-sync/preferences';
import { overwriteRecoveredSettings } from 'potber-client/services/settings-sync/recovery-overwrite';
import type { Settings } from './settings/types';
import type { BlockedUser } from 'potber-client/models/blocked-user';

export {
  SettingsSyncRequestError,
  type RemoteUserConfiguration,
} from 'potber-client/services/settings-sync/transport';

export type { SettingsSyncUnlockSource } from 'potber-client/services/settings-sync/recovery-merge';
export type { SyncedCollections } from 'potber-client/services/settings-sync/collections';

const SYNC_DEBOUNCE_MS = 750;

export type SettingsSyncState =
  'busy' | 'disabled' | 'locked' | 'enabled' | 'unavailable';

interface DecryptedRemote {
  key: CryptoKey;
  payload: EncryptedSettingsPayload;
  remote: RemoteUserConfiguration;
  values: Record<string, unknown>;
}

interface ParsedValues {
  settings: Settings;
  collections: SyncedCollections;
}

export default class SettingsSyncService extends Service {
  @tracked state: SettingsSyncState = 'busy';
  @tracked lastError: string | null = null;

  private accessToken?: string;
  private userId?: string;
  private key?: CryptoKey;
  private remote?: RemoteUserConfiguration;
  private uploadTimer?: number;
  private currentSettings?: Settings;
  private collections: SyncedCollections = emptyCollections();
  private pendingValues?: Record<string, unknown>;
  private onRemoteSettings?: (settings: Settings) => void;
  private onRemoteCollections?: (collections: SyncedCollections) => void;

  get hasRemoteConfiguration() {
    return Boolean(this.remote);
  }

  async initialize(
    localSettings: Settings,
    authentication: { userId: string; accessToken: string },
    onRemoteSettings?: (settings: Settings) => void,
    localCollections: SyncedCollections = emptyCollections(),
    onRemoteCollections?: (collections: SyncedCollections) => void,
  ): Promise<Settings> {
    this.state = 'busy';
    this.lastError = null;
    this.userId = authentication.userId;
    this.accessToken = authentication.accessToken;
    this.onRemoteSettings = onRemoteSettings;
    this.onRemoteCollections = onRemoteCollections;
    this.currentSettings = { ...localSettings };
    this.collections = cloneCollections(localCollections);

    try {
      const remote = await this.fetchRemote();
      if (!remote) {
        await this.disableWithoutRemote();
        return localSettings;
      }

      this.remote = remote;
      this.key = await this.loadKey();
      if (!this.key) {
        this.state = 'locked';
        return localSettings;
      }

      try {
        const merged = await this.decryptAndMerge(
          remote,
          this.key,
          this.currentValues,
        );
        const parsed = this.parseValues(merged.values);
        this.commitValues(parsed);
        this.state = 'enabled';
        if (merged.shouldUpload) this.scheduleUpload(merged.values);
        return parsed.settings;
      } catch (error) {
        this.lastError = errorMessage(error);
        this.state = 'locked';
        return localSettings;
      }
    } catch (error) {
      this.handleRequestError(error);
      return localSettings;
    }
  }

  async enable(localSettings: Settings): Promise<string> {
    this.ensureAuthenticated();
    this.state = 'busy';
    this.lastError = null;

    try {
      const existing = await this.fetchRemote();
      if (existing) {
        this.remote = existing;
        this.state = 'locked';
        throw new Error(
          'Encrypted settings already exist. Unlock them with the recovery key.',
        );
      }

      const { key, recoveryKey } = await createRecoveryKey();
      this.currentSettings = { ...localSettings };
      const values = this.currentValues;
      const metadata = createInitialMetadata(values, createLocalFieldClock);
      writeSyncMetadata(this.requireUserId(), metadata);
      const encrypted = await this.encrypt(values, key, metadata);
      const remote = await this.writeRemote(encrypted);

      await this.storeKey(key);
      this.key = key;
      this.remote = remote;
      this.state = 'enabled';
      return recoveryKey;
    } catch (error) {
      if (this.state !== 'locked') this.handleRequestError(error);
      throw error;
    }
  }

  async unlockHasDifferences(
    recoveryKey: string,
    localSettings: Settings,
  ): Promise<boolean> {
    this.ensureAuthenticated();
    this.lastError = null;

    try {
      this.currentSettings = { ...localSettings };
      const { values } = await this.decryptForUnlock(recoveryKey);
      return syncedValuesDiffer(this.currentValues, values);
    } catch (error) {
      this.throwUnlockError(error);
    }
  }

  async unlock(
    recoveryKey: string,
    localSettings: Settings,
    source: SettingsSyncUnlockSource,
  ): Promise<Settings> {
    this.ensureAuthenticated();
    this.state = 'busy';
    this.lastError = null;

    try {
      this.currentSettings = { ...localSettings };
      const localValues = this.currentValues;
      const decrypted = await this.decryptForUnlock(recoveryKey);
      const values = mergeUnlockValues(source, localValues, decrypted.values);
      let metadata = metadataFromPayload(values, decrypted.payload);

      if (syncedValuesDiffer(decrypted.values, values)) {
        const overwritten = await overwriteRecoveredSettings(
          values,
          decrypted,
          {
            fetchRemote: () => this.fetchRemote(),
            decrypt: this.decryptPayload,
            encrypt: this.encrypt,
            write: (encrypted, revision) =>
              this.writeRevision(encrypted, revision),
          },
        );
        metadata = overwritten.metadata;
        decrypted.remote = overwritten.remote;
      }

      const parsed = this.parseValues(values);
      await this.storeKey(decrypted.key);
      writeSyncMetadata(this.requireUserId(), metadata);
      this.key = decrypted.key;
      this.remote = decrypted.remote;
      this.state = 'enabled';
      this.commitValues(parsed, { notifySettings: true });
      return parsed.settings;
    } catch (error) {
      this.throwUnlockError(error);
    }
  }

  settingChanged(key: keyof Settings, settings: Settings) {
    this.currentSettings = { ...settings };
    if (this.state === 'disabled' || !this.userId) return;
    this.valueChanged(preferenceFieldKey(key));
  }

  blockedUsersChanged(blockedUsers: BlockedUser[]) {
    this.collections = { ...this.collections, blockedUsers: [...blockedUsers] };
    if (!this.userId) return;
    this.valueChanged(BLOCKED_USERS_FIELD);
  }

  boardFavoritesChanged(boardFavoriteIds: string[]) {
    this.collections = {
      ...this.collections,
      boardFavoriteIds: [...boardFavoriteIds],
    };
    if (!this.userId) return;
    this.valueChanged(BOARD_FAVORITES_FIELD);
  }

  savedPostsChanged(savedPosts: PersistedSavedPost[]) {
    this.collections = { ...this.collections, savedPosts: [...savedPosts] };
    if (!this.userId) return;
    this.valueChanged(SAVED_POSTS_FIELD);
  }

  private valueChanged(key: string) {
    if (this.state === 'disabled' || this.state === 'locked') return;
    recordLocalFieldChange(this.requireUserId(), key);
    const values = this.currentValues;
    this.pendingValues = values;
    this.scheduleUpload(values);
  }

  private scheduleUpload(values: Record<string, unknown>) {
    if (this.state !== 'enabled' || !this.key) return;
    this.pendingValues = { ...values };
    if (this.uploadTimer) window.clearTimeout(this.uploadTimer);
    this.uploadTimer = window.setTimeout(() => {
      this.uploadTimer = undefined;
      void this.syncNow();
    }, SYNC_DEBOUNCE_MS);
  }

  async syncNow(values = this.pendingValues): Promise<void> {
    const key = this.key;
    if (!values || this.state !== 'enabled' || !key) return;
    this.cancelScheduledUpload();
    this.pendingValues = undefined;
    this.lastError = null;

    try {
      await this.uploadWithConflictRetry(values, key);
    } catch (error) {
      if (this.key !== key) return;
      this.lastError = errorMessage(error);
      this.pendingValues ??= values;
    }
  }

  private cancelScheduledUpload() {
    if (this.uploadTimer) {
      window.clearTimeout(this.uploadTimer);
      this.uploadTimer = undefined;
    }
  }

  private async uploadWithConflictRetry(
    values: Record<string, unknown>,
    key: CryptoKey,
  ) {
    try {
      this.remote = await this.writeValues(values, key, this.remote?.revision);
    } catch (error) {
      if (!isRevisionConflict(error)) throw error;
      await this.resolveConflict(values);
    }
  }

  async forgetThisDevice() {
    this.cancelScheduledUpload();
    await this.clearLocalSyncState();
    this.cancelScheduledUpload();
    this.pendingValues = undefined;
    this.key = undefined;
    this.state = this.remote ? 'locked' : 'disabled';
  }

  async deleteSyncedConfiguration() {
    this.ensureAuthenticated();
    await this.deleteRemote();
    await this.disableWithoutRemote();
  }

  protected async fetchRemote(): Promise<RemoteUserConfiguration | null> {
    return fetchRemoteSettings(this.ensureAuthenticated());
  }

  protected async writeRemote(
    value: WriteUserConfiguration,
  ): Promise<RemoteUserConfiguration> {
    return writeRemoteSettings(this.ensureAuthenticated(), value);
  }

  private async writeValues(
    values: Record<string, unknown>,
    key: CryptoKey,
    expectedRevision: WriteUserConfiguration['expectedRevision'],
  ): Promise<RemoteUserConfiguration> {
    const metadata = readOrCreateSyncMetadata(this.requireUserId(), values);
    const encrypted = await this.encrypt(values, key, metadata);
    return this.writeRevision(encrypted, expectedRevision);
  }

  private writeRevision(
    encrypted: WriteUserConfiguration,
    expectedRevision: WriteUserConfiguration['expectedRevision'],
  ): Promise<RemoteUserConfiguration> {
    return this.writeRemote({ ...encrypted, expectedRevision });
  }

  protected async deleteRemote(): Promise<void> {
    await deleteRemoteSettings(this.ensureAuthenticated());
  }

  protected async loadKey(): Promise<CryptoKey | undefined> {
    return readDeviceKey(this.requireUserId());
  }

  protected async storeKey(key: CryptoKey): Promise<void> {
    await writeDeviceKey(this.requireUserId(), key);
  }

  protected async removeKey(): Promise<void> {
    if (this.userId) await deleteDeviceKey(this.userId);
  }

  private async decryptAndMerge(
    remote: RemoteUserConfiguration,
    key: CryptoKey,
    localValues: Record<string, unknown>,
  ): Promise<MergeResult> {
    const payload = await this.decryptPayload(remote, key);
    return mergeAndStoreRemoteSettings(
      this.requireUserId(),
      localValues,
      payload,
    );
  }

  private decryptPayload = (remote: RemoteUserConfiguration, key: CryptoKey) =>
    openSettingsPayload(remote, key, this.requireUserId());

  private async decryptForUnlock(
    recoveryKey: string,
  ): Promise<DecryptedRemote> {
    const key = await importRecoveryKey(recoveryKey);
    const remote = this.remote ?? (await this.fetchRemote());
    if (!remote) {
      throw new Error('No encrypted settings exist for this account.');
    }
    this.remote = remote;
    const payload = await this.decryptPayload(remote, key);
    const values = valuesFromPayload(payload);
    this.parseValues(values);
    return { key, payload, remote, values };
  }

  private encrypt = (
    values: Record<string, unknown>,
    key: CryptoKey,
    metadata: SettingsSyncMetadata,
  ) =>
    sealSettingsPayload(
      values,
      metadata,
      createLocalFieldClock,
      key,
      this.requireUserId(),
    );

  private async resolveConflict(localValues: Record<string, unknown>) {
    const remote = await this.fetchRemote();
    if (!remote) {
      await this.disableWithoutRemote();
      return;
    }
    const merged = await this.decryptAndMerge(remote, this.key!, localValues);
    this.commitValues(this.parseValues(merged.values), {
      notifySettings: true,
    });
    // Adopt the fetched revision only after its values were applied.
    this.remote = remote;
    this.remote = await this.writeValues(
      merged.values,
      this.key!,
      remote.revision,
    );
  }

  private get currentValues(): Record<string, unknown> {
    return {
      ...preferencesToSyncValues(this.currentSettings),
      ...collectionsToValues(this.collections),
    };
  }

  /**
   * Reads synced values into settings and collections and throws if any field
   * is invalid. Callers parse before changing state, so an invalid copy applies nothing.
   */
  private parseValues(values: Record<string, unknown>): ParsedValues {
    return {
      settings: preferencesFromSyncValues(values, this.currentSettings),
      collections: collectionsFromValues(values),
    };
  }

  private commitValues(
    { settings, collections }: ParsedValues,
    { notifySettings = false } = {},
  ) {
    this.currentSettings = settings;
    this.collections = cloneCollections(collections);
    if (notifySettings) this.onRemoteSettings?.(settings);
    this.onRemoteCollections?.(cloneCollections(collections));
  }

  /**
   * Settles the service after the account's remote copy is gone: forgets the
   * device key and field clocks so a later setup starts fresh.
   */
  private async disableWithoutRemote() {
    await this.clearLocalSyncState();
    this.key = undefined;
    this.remote = undefined;
    this.state = 'disabled';
    this.lastError = null;
  }

  private async clearLocalSyncState() {
    await this.removeKey();
    if (this.userId) {
      clearSyncMetadata(this.userId);
    }
  }

  private ensureAuthenticated() {
    if (!this.accessToken || !this.userId) {
      throw new Error('Encrypted settings sync requires authentication.');
    }
    return this.accessToken;
  }

  private requireUserId() {
    if (!this.userId) throw new Error('No authenticated user is available.');
    return this.userId;
  }

  private handleRequestError(error: unknown) {
    this.lastError = errorMessage(error);
    this.state = 'unavailable';
  }

  private throwUnlockError(error: unknown): never {
    this.state = this.remote ? 'locked' : 'disabled';
    throw new Error('Der Wiederherstellungsschlüssel ist ungültig.', {
      cause: error,
    });
  }
}

function errorMessage(error: unknown) {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}
