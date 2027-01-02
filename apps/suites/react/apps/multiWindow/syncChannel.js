/**
 * @module apps/suites/react/apps/multiWindow/syncChannel
 * @summary Idiomatic delta-batched BroadcastChannel protocol for synchronizing row edits, bulk batches,
 * filters, and sorts between two React + AG Grid windows without full-store serialization.
 */

export const syncChannelName = 'multi-window-benchmark-sync-v1';

/**
 * @summary Opens a BroadcastChannel instance bound to the benchmark synchronization channel name.
 * @returns {BroadcastChannel}
 */
export function openSyncChannel() {
  return new BroadcastChannel(syncChannelName);
}

/**
 * @summary Builds an AG Grid text filter model matching the benchmark region filter value.
 * @param {String} region `'ALL'` or a region code such as `'EMEA'`.
 * @returns {Object|null}
 */
export function createRegionFilterModel(region) {
  if (!region || region === 'ALL') {
    return null;
  }

  return {
    region: {
      filterType: 'text',
      type: 'equals',
      filter: region
    }
  };
}

/**
 * @summary Builds an AG Grid column state array matching the benchmark sort specification.
 * @param {'id:ASC'|'notional:DESC'} sortMode
 * @returns {Object[]}
 */
export function createSortColumnState(sortMode) {
  if (sortMode === 'notional:DESC') {
    return [{ colId: 'notional', sort: 'desc' }];
  }

  return [{ colId: 'id', sort: 'asc' }];
}
