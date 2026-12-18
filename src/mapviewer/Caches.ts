import { CacheFiles, ProgressListener } from "../rs/cache/CacheFiles";
import { CacheInfo, getLatestCache } from "../rs/cache/CacheInfo";
import { CacheType, detectCacheType } from "../rs/cache/CacheType";
import { isSharedMemorySupported } from "../util/DeviceUtil";

const CACHE_PATH = process.env.PUBLIC_URL + "/caches/";

export async function fetchCacheInfos(): Promise<CacheInfo[]> {
    // Revalidate, so a new version is picked up on the next load instead of when the copy expires.
    const resp = await fetch(CACHE_PATH + "caches.json", { cache: "no-cache" });
    return resp.json();
}

export type CacheList = {
    caches: CacheInfo[];
    latest: CacheInfo;
};

export async function fetchCacheList(): Promise<CacheList | undefined> {
    const caches = await fetchCacheInfos();
    const latest = getLatestCache(caches);
    if (!latest) {
        return undefined;
    }
    return {
        caches,
        latest,
    };
}

export type LoadedCache = {
    info: CacheInfo;
    type: CacheType;
    files: CacheFiles;
    xteas: XteaMap;
};

export async function loadCacheFiles(
    info: CacheInfo,
    signal?: AbortSignal,
    progressListener?: ProgressListener,
): Promise<LoadedCache> {
    const cachePath = CACHE_PATH + info.name + "/";

    // Failing to clean up (e.g. storage is blocked) must not stop the world from loading.
    deleteOldCaches(info.name).catch(console.error);

    const xteasPromise = fetchXteas(cachePath + "keys.json", signal);

    const cacheType = detectCacheType(info);
    const files = await CacheFiles.fetchFiles(
        cacheType,
        cachePath,
        info.name,
        isSharedMemorySupported,
        signal,
        progressListener,
    );

    const xteas = await xteasPromise;

    return {
        info,
        type: cacheType,
        files,
        xteas,
    };
}

// Earlier versions of the game cache this browser still holds. Each version has its own name (see
// scripts/sync-rs-sdk-cache.ts), so they are never read again.
export async function deleteOldCaches(currentName: string): Promise<void> {
    const names = await caches.keys();
    await Promise.all(
        names
            .filter((name) => name.startsWith("rs-sdk-") && name !== currentName)
            .map((name) => caches.delete(name)),
    );
}

export type XteaMap = Map<number, number[]>;

export async function fetchXteas(url: RequestInfo, signal?: AbortSignal): Promise<XteaMap> {
    const resp = await fetch(url, {
        signal,
    });
    const data: Record<string, number[]> = await resp.json();
    return new Map(Object.keys(data).map((key) => [parseInt(key), data[key]]));
}
