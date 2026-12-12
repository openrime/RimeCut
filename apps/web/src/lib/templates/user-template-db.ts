import type { TemplateDefinition } from "./types";

const DB_NAME = "rimecut-user-templates";
const STORE_NAME = "templates";
const DB_VERSION = 1;

function openDB(): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		const request = indexedDB.open(DB_NAME, DB_VERSION);
		request.onerror = () => reject(request.error);
		request.onsuccess = () => resolve(request.result);
		request.onupgradeneeded = (event) => {
			const db = (event.target as IDBOpenDBRequest).result;
			if (!db.objectStoreNames.contains(STORE_NAME)) {
				db.createObjectStore(STORE_NAME, { keyPath: "id" });
			}
		};
	});
}

export async function loadUserTemplates(): Promise<TemplateDefinition[]> {
	const db = await openDB();
	const tx = db.transaction([STORE_NAME], "readonly");
	const store = tx.objectStore(STORE_NAME);
	return new Promise((resolve, reject) => {
		const request = store.getAll();
		request.onerror = () => reject(request.error);
		request.onsuccess = () => resolve(request.result ?? []);
	});
}

export async function saveUserTemplate(
	template: TemplateDefinition,
): Promise<void> {
	const db = await openDB();
	const tx = db.transaction([STORE_NAME], "readwrite");
	const store = tx.objectStore(STORE_NAME);
	return new Promise((resolve, reject) => {
		const request = store.put(template);
		request.onerror = () => reject(request.error);
		request.onsuccess = () => resolve();
	});
}

export async function deleteUserTemplate(id: string): Promise<void> {
	const db = await openDB();
	const tx = db.transaction([STORE_NAME], "readwrite");
	const store = tx.objectStore(STORE_NAME);
	return new Promise((resolve, reject) => {
		const request = store.delete(id);
		request.onerror = () => reject(request.error);
		request.onsuccess = () => resolve();
	});
}

export async function clearUserTemplates(): Promise<void> {
	const db = await openDB();
	const tx = db.transaction([STORE_NAME], "readwrite");
	const store = tx.objectStore(STORE_NAME);
	return new Promise((resolve, reject) => {
		const request = store.clear();
		request.onerror = () => reject(request.error);
		request.onsuccess = () => resolve();
	});
}
