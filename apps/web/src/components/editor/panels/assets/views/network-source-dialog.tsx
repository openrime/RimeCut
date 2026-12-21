"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { useT } from "@/lib/i18n";
import {
	defaultPortForNetworkProtocol,
	formatNetworkSourceLabel,
	isStreamingManifestName,
	normalizeNetworkRemotePath,
	parseNetworkSourceUrl,
} from "@/lib/media/network-source-utils";
import type {
	DirectNetworkDownloadInput,
	NetworkRemoteEntry,
	NetworkSourceProtocol,
	NetworkSourceSummary,
	SaveNetworkSourceInput,
} from "@/lib/media/network-source-utils";

export function NetworkSourceDialog({
	open,
	onOpenChange,
	editingSource,
	onSave,
	onTestConnection,
	onDirectImportFile,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	editingSource: NetworkSourceSummary | null;
	onSave: (input: SaveNetworkSourceInput) => Promise<void>;
	onTestConnection: (
		input: SaveNetworkSourceInput,
	) => Promise<NetworkRemoteEntry[]>;
	onDirectImportFile: (input: DirectNetworkDownloadInput) => Promise<void>;
}) {
	const t = useT("editor.panels");
	const [quickUrl, setQuickUrl] = useState("");
	const [name, setName] = useState("");
	const [protocol, setProtocol] = useState<NetworkSourceProtocol>("webdav");
	const [useTls, setUseTls] = useState(false);
	const [host, setHost] = useState("");
	const [portText, setPortText] = useState("80");
	const [portCustomized, setPortCustomized] = useState(false);
	const [basePath, setBasePath] = useState("/");
	const [username, setUsername] = useState("");
	const [password, setPassword] = useState("");
	const [passwordTouched, setPasswordTouched] = useState(false);
	const [isBusy, setIsBusy] = useState(false);
	const [statusMessage, setStatusMessage] = useState<{
		kind: "success" | "error";
		text: string;
	} | null>(null);

	useEffect(() => {
		if (!open) return;
		setStatusMessage(null);
		setQuickUrl("");
		if (editingSource) {
			setName(editingSource.name);
			setProtocol(editingSource.protocol);
			setUseTls(editingSource.useTls);
			setHost(editingSource.host);
			setPortText(String(editingSource.port));
			setPortCustomized(
				editingSource.port !==
					defaultPortForNetworkProtocol(
						editingSource.protocol,
						editingSource.useTls,
					),
			);
			setBasePath(editingSource.basePath);
			setUsername(editingSource.username);
			setPassword("");
			setPasswordTouched(false);
			return;
		}
		setName("");
		setProtocol("webdav");
		setUseTls(false);
		setHost("");
		setPortText("80");
		setPortCustomized(false);
		setBasePath("/");
		setUsername("");
		setPassword("");
		setPasswordTouched(false);
	}, [open, editingSource]);

	const handleProtocolChange = (next: NetworkSourceProtocol) => {
		const nextTls = next === "ftp" ? false : useTls;
		setProtocol(next);
		setUseTls(nextTls);
		if (!portCustomized) {
			setPortText(String(defaultPortForNetworkProtocol(next, nextTls)));
		}
	};

	const handleTlsChange = (checked: boolean) => {
		if (protocol === "ftp") return;
		setUseTls(checked);
		if (!portCustomized) {
			setPortText(String(defaultPortForNetworkProtocol(protocol, checked)));
		}
	};

	const applyParsedUrl = (rawValue: string) => {
		try {
			const parsed = parseNetworkSourceUrl(rawValue, protocol);
			setProtocol(parsed.protocol);
			setUseTls(parsed.useTls);
			setHost(parsed.host);
			setPortText(String(parsed.port));
			setPortCustomized(
				parsed.port !==
					defaultPortForNetworkProtocol(parsed.protocol, parsed.useTls),
			);
			setBasePath(parsed.remotePath);
			if (parsed.username !== undefined) setUsername(parsed.username);
			if (parsed.password !== undefined) {
				setPassword(parsed.password);
				setPasswordTouched(true);
			}
			setStatusMessage(null);
		} catch (error) {
			setStatusMessage({
				kind: "error",
				text: error instanceof Error ? error.message : String(error),
			});
		}
	};

	const buildDraftInput = (): SaveNetworkSourceInput => {
		let resolvedProtocol = protocol;
		let resolvedTls = protocol === "ftp" ? false : useTls;
		let resolvedHost = host.trim();
		let resolvedPort = portText.trim()
			? Number.parseInt(portText.trim(), 10)
			: defaultPortForNetworkProtocol(resolvedProtocol, resolvedTls);
		let resolvedPath = basePath.trim() || "/";
		let resolvedUsername = username.trim();
		let resolvedPassword: string | undefined =
			editingSource && !passwordTouched ? undefined : password;

		if (!resolvedHost && quickUrl.trim()) {
			const parsed = parseNetworkSourceUrl(quickUrl, protocol);
			resolvedProtocol = parsed.protocol;
			resolvedTls = parsed.useTls;
			resolvedHost = parsed.host;
			resolvedPort = parsed.port;
			resolvedPath = parsed.remotePath;
			if (!resolvedUsername && parsed.username) {
				resolvedUsername = parsed.username;
			}
			if (!passwordTouched && parsed.password !== undefined) {
				resolvedPassword = parsed.password;
			}
		} else if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(resolvedHost)) {
			const parsed = parseNetworkSourceUrl(resolvedHost, protocol);
			resolvedProtocol = parsed.protocol;
			resolvedTls = parsed.useTls;
			resolvedHost = parsed.host;
			resolvedPort = parsed.port;
			if (resolvedPath === "/" && parsed.remotePath !== "/") {
				resolvedPath = parsed.remotePath;
			}
			if (!resolvedUsername && parsed.username) {
				resolvedUsername = parsed.username;
			}
			if (!passwordTouched && parsed.password !== undefined) {
				resolvedPassword = parsed.password;
			}
		}

		if (!resolvedHost) {
			throw new Error(t("assets.network.error_host_required"));
		}
		if (
			!Number.isInteger(resolvedPort) ||
			resolvedPort < 1 ||
			resolvedPort > 65535
		) {
			throw new Error(t("assets.network.error_invalid_port"));
		}
		if (isStreamingManifestName(resolvedPath)) {
			throw new Error(t("assets.network.error_streaming_unsupported"));
		}
		const normalizedPath = normalizeNetworkRemotePath(resolvedPath);
		const cleanPath =
			normalizedPath.length > 1 && normalizedPath.endsWith("/")
				? normalizedPath.slice(0, -1)
				: normalizedPath;
		const displayName = formatNetworkSourceLabel({
			name,
			protocol: resolvedProtocol,
			host: resolvedHost,
			port: resolvedPort,
			useTls: resolvedTls,
			basePath: cleanPath,
		});

		return {
			...(editingSource ? { id: editingSource.id } : {}),
			name: displayName,
			protocol: resolvedProtocol,
			host: resolvedHost,
			port: resolvedPort,
			useTls: resolvedTls,
			basePath: cleanPath,
			username: resolvedUsername,
			password: resolvedPassword,
		};
	};

	const looksLikeSingleFile = (() => {
		const candidate = (basePath.trim() || quickUrl.trim()).split(/[?#]/, 1)[0];
		if (!candidate || candidate.endsWith("/")) return false;
		const leaf = candidate.split("/").pop() ?? "";
		return /\.[a-zA-Z0-9]{2,6}$/.test(leaf) && !isStreamingManifestName(leaf);
	})();

	const handleTest = async () => {
		setIsBusy(true);
		setStatusMessage(null);
		try {
			const draft = buildDraftInput();
			const items = await onTestConnection(draft);
			setStatusMessage({
				kind: "success",
				text: t("assets.network.test_success", { count: items.length }),
			});
		} catch (error) {
			setStatusMessage({
				kind: "error",
				text: error instanceof Error ? error.message : String(error),
			});
		} finally {
			setIsBusy(false);
		}
	};

	const handleSave = async () => {
		setIsBusy(true);
		setStatusMessage(null);
		try {
			const draft = buildDraftInput();
			await onSave(draft);
			onOpenChange(false);
		} catch (error) {
			setStatusMessage({
				kind: "error",
				text: error instanceof Error ? error.message : String(error),
			});
		} finally {
			setIsBusy(false);
		}
	};

	const handleDirectImport = async () => {
		setIsBusy(true);
		setStatusMessage(null);
		try {
			const draft = buildDraftInput();
			await onDirectImportFile({
				protocol: draft.protocol,
				host: draft.host,
				port: draft.port,
				useTls: draft.useTls,
				remotePath: draft.basePath,
				username: draft.username,
				password: draft.password,
			});
			onOpenChange(false);
		} catch (error) {
			setStatusMessage({
				kind: "error",
				text: error instanceof Error ? error.message : String(error),
			});
		} finally {
			setIsBusy(false);
		}
	};

	const suggestedPlaceholder = formatNetworkSourceLabel({
		protocol,
		host: host.trim() || "192.168.1.10",
		port: Number.parseInt(portText, 10) || undefined,
		useTls: protocol === "ftp" ? false : useTls,
		basePath: basePath.trim() || "/",
	});

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				className="sm:max-w-[460px]"
				data-testid="network-source-dialog"
			>
				<DialogHeader>
					<DialogTitle>
						{editingSource
							? t("assets.network.edit_title")
							: t("assets.network.add_title")}
					</DialogTitle>
					<DialogDescription>
						{t("assets.network.description")}
					</DialogDescription>
				</DialogHeader>

				<div className="grid gap-3 py-1">
					<div className="grid gap-1.5">
						<Label htmlFor="network-source-quick-url">
							{t("assets.network.quick_url_label")}
						</Label>
						<div className="flex gap-2">
							<Input
								id="network-source-quick-url"
								data-testid="network-source-quick-url"
								value={quickUrl}
								onChange={(event) => setQuickUrl(event.target.value)}
								onBlur={() => {
									if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(quickUrl.trim())) {
										applyParsedUrl(quickUrl);
									}
								}}
								placeholder="ftp://192.168.1.10/videos · http://nas:5244/dav"
								disabled={isBusy}
							/>
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() => applyParsedUrl(quickUrl)}
								disabled={isBusy || !quickUrl.trim()}
							>
								{t("assets.network.parse_url")}
							</Button>
						</div>
					</div>

					<div className="grid grid-cols-2 gap-3">
						<div className="grid gap-1.5">
							<Label htmlFor="network-source-protocol">
								{t("assets.network.protocol_label")}
							</Label>
							<Select
								value={protocol}
								onValueChange={(val) =>
									handleProtocolChange(val as NetworkSourceProtocol)
								}
								disabled={isBusy}
							>
								<SelectTrigger
									id="network-source-protocol"
									data-testid="network-source-protocol"
								>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="webdav">WebDAV</SelectItem>
									<SelectItem value="http">HTTP / HTTPS</SelectItem>
									<SelectItem value="ftp">FTP</SelectItem>
								</SelectContent>
							</Select>
						</div>

						<div className="grid gap-1.5">
							<Label htmlFor="network-source-name">
								{t("assets.network.name_label")}
							</Label>
							<Input
								id="network-source-name"
								data-testid="network-source-name"
								value={name}
								onChange={(event) => setName(event.target.value)}
								placeholder={suggestedPlaceholder}
								disabled={isBusy}
							/>
						</div>
					</div>

					<div className="grid grid-cols-[1fr_96px] gap-3">
						<div className="grid gap-1.5">
							<Label htmlFor="network-source-host">
								{t("assets.network.host_label")}
							</Label>
							<Input
								id="network-source-host"
								data-testid="network-source-host"
								value={host}
								onChange={(event) => setHost(event.target.value)}
								placeholder="192.168.1.10"
								disabled={isBusy}
							/>
						</div>
						<div className="grid gap-1.5">
							<Label htmlFor="network-source-port">
								{t("assets.network.port_label")}
							</Label>
							<Input
								id="network-source-port"
								data-testid="network-source-port"
								type="number"
								min={1}
								max={65535}
								value={portText}
								onChange={(event) => {
									setPortText(event.target.value);
									setPortCustomized(true);
								}}
								disabled={isBusy}
							/>
						</div>
					</div>

					<div className="grid gap-1.5">
						<div className="flex items-center justify-between">
							<Label htmlFor="network-source-path">
								{t("assets.network.path_label")}
							</Label>
							{protocol !== "ftp" ? (
								<div className="flex items-center gap-1.5">
									<Checkbox
										id="network-source-tls"
										data-testid="network-source-tls"
										checked={useTls}
										onCheckedChange={(checked) =>
											handleTlsChange(checked === true)
										}
										disabled={isBusy}
									/>
									<Label
										htmlFor="network-source-tls"
										className="text-xs font-normal cursor-pointer"
									>
										HTTPS / SSL
									</Label>
								</div>
							) : null}
						</div>
						<Input
							id="network-source-path"
							data-testid="network-source-path"
							value={basePath}
							onChange={(event) => setBasePath(event.target.value)}
							placeholder="/dav/media"
							disabled={isBusy}
						/>
					</div>

					<div className="grid grid-cols-2 gap-3">
						<div className="grid gap-1.5">
							<Label htmlFor="network-source-username">
								{t("assets.network.username_label")}
							</Label>
							<Input
								id="network-source-username"
								data-testid="network-source-username"
								value={username}
								onChange={(event) => setUsername(event.target.value)}
								placeholder={
									protocol === "ftp"
										? "anonymous"
										: t("assets.network.optional")
								}
								autoComplete="off"
								disabled={isBusy}
							/>
						</div>
						<div className="grid gap-1.5">
							<Label htmlFor="network-source-password">
								{t("assets.network.password_label")}
							</Label>
							<Input
								id="network-source-password"
								data-testid="network-source-password"
								type="password"
								value={password}
								onChange={(event) => {
									setPassword(event.target.value);
									setPasswordTouched(true);
								}}
								placeholder={
									editingSource?.hasPassword && !passwordTouched
										? t("assets.network.password_unchanged")
										: t("assets.network.optional")
								}
								autoComplete="new-password"
								disabled={isBusy}
							/>
						</div>
					</div>

					{statusMessage ? (
						<p
							role={statusMessage.kind === "error" ? "alert" : "status"}
							className={
								statusMessage.kind === "error"
									? "text-destructive text-xs"
									: "text-emerald-600 dark:text-emerald-400 text-xs"
							}
						>
							{statusMessage.text}
						</p>
					) : null}
				</div>

				<DialogFooter className="flex-wrap gap-2 sm:justify-between">
					<Button
						type="button"
						variant="outline"
						onClick={handleTest}
						disabled={isBusy}
						data-testid="network-source-test-btn"
					>
						{t("assets.network.test_button")}
					</Button>
					<div className="flex items-center gap-2">
						{!editingSource && looksLikeSingleFile ? (
							<Button
								type="button"
								variant="secondary"
								onClick={handleDirectImport}
								disabled={isBusy}
								data-testid="network-source-direct-import-btn"
							>
								{t("assets.network.import_direct_button")}
							</Button>
						) : null}
						<Button
							type="button"
							variant="ghost"
							onClick={() => onOpenChange(false)}
							disabled={isBusy}
						>
							{t("assets.browser.cancel")}
						</Button>
						<Button
							type="button"
							onClick={handleSave}
							disabled={isBusy}
							data-testid="network-source-save-btn"
						>
							{t("assets.network.save_button")}
						</Button>
					</div>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
