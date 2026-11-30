/**
 * The pieces for a desktop shell's main process: a file store, the route that
 * serves a page's storage requests from it, and the close hook's main-process
 * half.
 */
export { createFileStore, FileAdapter, fileError, type FileStoreOptions } from "./fileStore.ts";
export { storageRoute, type RequestFrom, type StorageRoute, type StorageRouteOptions } from "./route.ts";
export { flushPage, type FlushResult, type ScriptRunner } from "./closePage.ts";
