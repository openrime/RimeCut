import type { TemplateDefinition, TemplateFilter } from "@/lib/templates/types";

export interface RemoteTemplateListResponse {
	templates: RemoteTemplateSummary[];
	total: number;
	page: number;
	pageSize: number;
}

export interface RemoteTemplateSummary {
	id: string;
	name: string;
	description: string;
	category: string;
	tags: string[];
	thumbnail: string;
	duration: number;
	aspectRatio: string;
	downloads: number;
	rating: number;
	author: string;
}

export interface RemoteTemplateClient {
	search(
		query: string,
		filter?: TemplateFilter,
		page?: number,
	): Promise<RemoteTemplateListResponse>;

	getDetail(id: string): Promise<TemplateDefinition | null>;

	download(id: string): Promise<ArrayBuffer>;
}

export class MockRemoteTemplateClient implements RemoteTemplateClient {
	async search(): Promise<RemoteTemplateListResponse> {
		return { templates: [], total: 0, page: 1, pageSize: 20 };
	}

	async getDetail(): Promise<TemplateDefinition | null> {
		return null;
	}

	async download(): Promise<ArrayBuffer> {
		return new ArrayBuffer(0);
	}
}

let clientInstance: RemoteTemplateClient | null = null;

export function getRemoteTemplateClient(): RemoteTemplateClient {
	if (!clientInstance) {
		clientInstance = new MockRemoteTemplateClient();
	}
	return clientInstance;
}

export function setRemoteTemplateClient(client: RemoteTemplateClient): void {
	clientInstance = client;
}
