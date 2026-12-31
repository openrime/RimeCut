import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import {
	createSectionGroupController,
	Section,
	SectionContent,
	SectionGroupProvider,
	SectionHeader,
	SectionTitle,
} from "@/components/section";
import { EditorCore } from "@/core";
import { registerDefaultEffects } from "@/lib/effects";
import { buildDefaultMaskInstance, registerDefaultMasks } from "@/lib/masks";
import {
	CRITICAL_NAMESPACES,
	FALLBACK_CHAIN,
	I18nProvider,
	LOCALES,
	loadBundle,
	loadLocaleWithFallback,
	type Locale,
} from "@/lib/i18n";
import { buildDefaultScene } from "@/lib/scenes";
import type { TProject } from "@/lib/project/types";
import type {
	EffectElement,
	GaugeElement,
	VideoElement,
} from "@/lib/timeline/types";
import { mediaTimeFromSeconds, ZERO_MEDIA_TIME } from "@/lib/wasm";
import { PropertiesPanelTabs } from "../index";
import { usePropertiesStore } from "../stores/properties-store";
import { ClipEffectsTab, StandaloneEffectTab } from "../tabs/effects-tab";
import { MasksTab } from "../tabs/masks-tab";
import { MotionAttitudeEditor } from "../components/motion-attitude-editor";

const editor = EditorCore.getInstance();
const restores: Array<() => void> = [];

function createProjectFixture(): TProject {
	const mainScene = buildDefaultScene({ name: "Main scene", isMain: true });
	const now = new Date(0);
	return {
		metadata: {
			id: "project-section-toggle",
			name: "Section Toggle Test",
			duration: ZERO_MEDIA_TIME,
			createdAt: now,
			updatedAt: now,
		},
		scenes: [mainScene],
		currentSceneId: mainScene.id,
		settings: {
			fps: { numerator: 30, denominator: 1 },
			canvasSize: { width: 1920, height: 1080 },
			background: { type: "color", color: "#000000" },
		},
		version: 1,
	};
}

function mockEditor() {
	const project = createProjectFixture();
	const mainScene = project.scenes[0];
	restores.push(
		(() => {
			const s = spyOn(editor.project, "getActive").mockReturnValue(project);
			return () => s.mockRestore();
		})(),
		(() => {
			const s = spyOn(editor.project, "getActiveOrNull").mockReturnValue(
				project,
			);
			return () => s.mockRestore();
		})(),
		(() => {
			const s = spyOn(editor.scenes, "getActiveScene").mockReturnValue(
				mainScene,
			);
			return () => s.mockRestore();
		})(),
		(() => {
			const s = spyOn(editor.scenes, "getActiveSceneOrNull").mockReturnValue(
				mainScene,
			);
			return () => s.mockRestore();
		})(),
		(() => {
			const s = spyOn(editor.media, "getAssets").mockReturnValue([]);
			return () => s.mockRestore();
		})(),
	);
}

async function renderWithLocale({
	locale,
	node,
}: {
	locale: Locale;
	node: React.ReactNode;
}) {
	const bundles = await loadLocaleWithFallback(
		locale,
		CRITICAL_NAMESPACES,
		FALLBACK_CHAIN[locale],
	);
	return renderToStaticMarkup(
		<I18nProvider initialLocale={locale} initialBundles={bundles}>
			{node}
		</I18nProvider>,
	);
}

function makeFakeSection(
	controller: ReturnType<typeof createSectionGroupController>,
) {
	let isOpen = controller.getInitialOpen();
	const id = Symbol("section");
	const unregister = controller.register({
		id,
		entry: {
			getIsOpen: () => isOpen,
			setIsOpen: (next) => {
				isOpen = next;
			},
		},
	});
	return {
		get isOpen() {
			return isOpen;
		},
		manualToggle() {
			isOpen = !isOpen;
			controller.notifySectionStateChange({ nextOpen: isOpen, manual: true });
		},
		unregister,
	};
}

afterEach(() => {
	for (const restore of restores.splice(0).reverse()) restore();
	usePropertiesStore.setState({
		activeTabPerType: {},
		tabActivationNonce: 0,
	});
});

describe("SectionGroupController toggle-all behavior (Issue #217)", () => {
	test("starts with all sections open and alternates collapse-all / expand-all on repeated toggles", () => {
		const controller = createSectionGroupController("el-1:panorama:0");
		expect(controller.getInitialOpen()).toBe(true);
		expect(controller.getSnapshot()).toEqual({
			hasCollapsible: false,
			anyOpen: false,
		});
		expect(controller.toggleAll()).toBeNull();

		const stitch = makeFakeSection(controller);
		const projection = makeFakeSection(controller);
		const params = makeFakeSection(controller);
		const calibration = makeFakeSection(controller);

		expect([
			stitch.isOpen,
			projection.isOpen,
			params.isOpen,
			calibration.isOpen,
		]).toEqual([true, true, true, true]);
		expect(controller.getSnapshot()).toEqual({
			hasCollapsible: true,
			anyOpen: true,
		});

		// First active-icon click collapses every category.
		expect(controller.toggleAll()).toBe(false);
		expect([
			stitch.isOpen,
			projection.isOpen,
			params.isOpen,
			calibration.isOpen,
		]).toEqual([false, false, false, false]);
		expect(controller.getSnapshot()).toEqual({
			hasCollapsible: true,
			anyOpen: false,
		});

		// Second active-icon click expands every category.
		expect(controller.toggleAll()).toBe(true);
		expect([
			stitch.isOpen,
			projection.isOpen,
			params.isOpen,
			calibration.isOpen,
		]).toEqual([true, true, true, true]);
		expect(controller.getSnapshot()).toEqual({
			hasCollapsible: true,
			anyOpen: true,
		});

		// Third active-icon click collapses again (rapid synchronous cycles work).
		expect(controller.toggleAll()).toBe(false);
		expect(controller.toggleAll()).toBe(true);
		expect([
			stitch.isOpen,
			projection.isOpen,
			params.isOpen,
			calibration.isOpen,
		]).toEqual([true, true, true, true]);
	});

	test("handles mixed manual and bulk toggles using live open state", () => {
		const controller = createSectionGroupController("el-1:panorama:0");
		const s1 = makeFakeSection(controller);
		const s2 = makeFakeSection(controller);
		const s3 = makeFakeSection(controller);

		// Manually collapse one section -> some are still open -> toggleAll collapses all.
		s1.manualToggle();
		expect([s1.isOpen, s2.isOpen, s3.isOpen]).toEqual([false, true, true]);
		expect(controller.getSnapshot()).toEqual({
			hasCollapsible: true,
			anyOpen: true,
		});
		expect(controller.toggleAll()).toBe(false);
		expect([s1.isOpen, s2.isOpen, s3.isOpen]).toEqual([false, false, false]);

		// Next toggleAll expands all.
		expect(controller.toggleAll()).toBe(true);
		expect([s1.isOpen, s2.isOpen, s3.isOpen]).toEqual([true, true, true]);

		// Manually collapse every section one by one -> toggleAll expands all on first click.
		s1.manualToggle();
		s2.manualToggle();
		s3.manualToggle();
		expect(controller.getSnapshot()).toEqual({
			hasCollapsible: true,
			anyOpen: false,
		});
		expect(controller.toggleAll()).toBe(true);
		expect([s1.isOpen, s2.isOpen, s3.isOpen]).toEqual([true, true, true]);

		// Collapse all, manually open one section -> toggleAll collapses all again.
		expect(controller.toggleAll()).toBe(false);
		s2.manualToggle();
		expect([s1.isOpen, s2.isOpen, s3.isOpen]).toEqual([false, true, false]);
		expect(controller.getSnapshot()).toEqual({
			hasCollapsible: true,
			anyOpen: true,
		});
		expect(controller.toggleAll()).toBe(false);
		expect([s1.isOpen, s2.isOpen, s3.isOpen]).toEqual([false, false, false]);
	});

	test("handles dynamically mounted and unmounted sections cleanly", () => {
		const controller = createSectionGroupController("el-1:gyro-stabilizer:0");
		const enable = makeFakeSection(controller);
		expect(enable.isOpen).toBe(true);

		// Sections mounted while expanded start open.
		const smoothing = makeFakeSection(controller);
		expect(smoothing.isOpen).toBe(true);

		// Bulk collapse sets newly-mounted default to closed.
		expect(controller.toggleAll()).toBe(false);
		const lateMounted = makeFakeSection(controller);
		expect(lateMounted.isOpen).toBe(false);

		// Manually opening a section resets newly-mounted default to open.
		enable.manualToggle();
		expect(enable.isOpen).toBe(true);
		const afterManualOpen = makeFakeSection(controller);
		expect(afterManualOpen.isOpen).toBe(true);

		// Unregistering all sections resets snapshot to empty and makes toggleAll a no-op.
		enable.unregister();
		smoothing.unregister();
		lateMounted.unregister();
		afterManualOpen.unregister();
		expect(controller.getSnapshot()).toEqual({
			hasCollapsible: false,
			anyOpen: false,
		});
		expect(controller.toggleAll()).toBeNull();
	});

	test("notifies subscribers only when hasCollapsible or anyOpen changes", () => {
		const controller = createSectionGroupController("el-1:tracking:0");
		let notifications = 0;
		const unsubscribe = controller.subscribe(() => {
			notifications += 1;
		});

		const s1 = makeFakeSection(controller);
		expect(notifications).toBe(1); // false/false -> true/true
		const s2 = makeFakeSection(controller);
		expect(notifications).toBe(1); // still true/true

		s1.manualToggle();
		expect(notifications).toBe(1); // s2 still open -> anyOpen stays true
		s2.manualToggle();
		expect(notifications).toBe(2); // anyOpen flipped to false

		controller.toggleAll();
		expect(notifications).toBe(3); // anyOpen flipped to true

		unsubscribe();
		controller.toggleAll();
		expect(notifications).toBe(3);
	});

	test("setActiveTab increments tabActivationNonce to reset panel entry scope", () => {
		const store = usePropertiesStore.getState();
		expect(store.tabActivationNonce).toBe(0);

		store.setActiveTab("video", "panorama");
		expect(usePropertiesStore.getState().activeTabPerType.video).toBe(
			"panorama",
		);
		expect(usePropertiesStore.getState().tabActivationNonce).toBe(1);

		// Re-activating even the same tab programmatically (e.g. timeline badge) bumps the nonce.
		store.setActiveTab("video", "panorama");
		expect(usePropertiesStore.getState().tabActivationNonce).toBe(2);
	});
});

describe("Section and PropertiesPanelTabs rendering", () => {
	test("opens all collapsible sections inside SectionGroupProvider on entry, even with defaultOpen=false", () => {
		const controller = createSectionGroupController("el-1:graphic:0");
		const groupedHtml = renderToStaticMarkup(
			<SectionGroupProvider controller={controller}>
				<Section collapsible defaultOpen={false} sectionKey="el-1:stroke">
					<SectionHeader>
						<SectionTitle>Stroke</SectionTitle>
					</SectionHeader>
					<SectionContent>Stroke controls</SectionContent>
				</Section>
			</SectionGroupProvider>,
		);
		expect(groupedHtml).toContain('data-section-key="el-1:stroke"');
		expect(groupedHtml).toContain('data-state="open"');
		expect(groupedHtml).toContain('aria-expanded="true"');
		expect(groupedHtml).toContain("grid-rows-[1fr]");

		// Outside SectionGroupProvider, defaultOpen=false is preserved.
		const standaloneHtml = renderToStaticMarkup(
			<Section collapsible defaultOpen={false} sectionKey="export:advanced">
				<SectionHeader>
					<SectionTitle>Advanced</SectionTitle>
				</SectionHeader>
				<SectionContent>Advanced controls</SectionContent>
			</Section>,
		);
		expect(standaloneHtml).toContain('data-section-key="export:advanced"');
		expect(standaloneHtml).toContain('data-state="closed"');
		expect(standaloneHtml).toContain('aria-expanded="false"');
		expect(standaloneHtml).toContain("grid-rows-[0fr]");
	});

	test("keeps non-collapsible Section open without collapsible state attributes inside SectionGroupProvider", () => {
		const controller = createSectionGroupController("el-1:transform:0");
		const html = renderToStaticMarkup(
			<SectionGroupProvider controller={controller}>
				<Section sectionKey="el-1:transform">
					<SectionContent>Transform controls</SectionContent>
				</Section>
			</SectionGroupProvider>,
		);
		expect(html).toContain('data-section-key="el-1:transform"');
		expect(html).not.toContain('data-state="closed"');
		expect(html).not.toContain('data-state="open"');
		expect(html).not.toContain("aria-expanded=");
	});

	test("renders PropertiesPanelTabs with all categories open on initial entry", async () => {
		mockEditor();
		const tab = {
			id: "panorama",
			label: "editor.panels.properties.tab.media",
			icon: <span data-testid="icon-pano" />,
			content: () => (
				<div>
					<Section collapsible sectionKey="el-1:panorama-stitch">
						<SectionHeader>
							<SectionTitle>Stitch</SectionTitle>
						</SectionHeader>
						<SectionContent>Stitch body</SectionContent>
					</Section>
					<Section collapsible sectionKey="el-1:panorama-mode">
						<SectionHeader>
							<SectionTitle>Projection</SectionTitle>
						</SectionHeader>
						<SectionContent>Projection body</SectionContent>
					</Section>
				</div>
			),
		};

		const html = await renderWithLocale({
			locale: "zh-CN",
			node: (
				<PropertiesPanelTabs
					elementId="el-1"
					trackId="track-1"
					tabStateKey="el-1"
					visibleTabs={[tab]}
					activeTab={tab}
					tabActivationNonce={0}
					setActiveTab={() => {}}
				/>
			),
		});

		expect(html).toContain('data-testid="properties-tab-panorama"');
		expect(html).toContain('aria-pressed="true"');
		expect(html).toContain(
			'data-section-key="el-1:panorama-stitch" data-state="open"',
		);
		expect(html).toContain(
			'data-section-key="el-1:panorama-mode" data-state="open"',
		);
		expect(html.match(/data-state="open"/g)?.length).toBe(4); // 2 Sections + 2 SectionContents
		expect(html).not.toContain("grid-rows-[0fr]");
	});

	test("makes EffectSection, MaskItem, and MotionAttitude source section collapsible", async () => {
		registerDefaultEffects();
		registerDefaultMasks();
		mockEditor();
		const timing = {
			startTime: ZERO_MEDIA_TIME,
			duration: mediaTimeFromSeconds({ seconds: 5 }),
			trimStart: ZERO_MEDIA_TIME,
			trimEnd: ZERO_MEDIA_TIME,
		};

		const clipWithEffectAndMask: VideoElement = {
			...timing,
			id: "v1",
			name: "clip.mp4",
			type: "video",
			mediaId: "m1",
			params: {},
			effects: [
				{
					id: "eff-1",
					type: "effect-brightness",
					enabled: true,
					params: { bright: 0.1 },
				},
			],
			masks: [
				{
					...buildDefaultMaskInstance({ maskType: "rectangle" }),
					id: "mask-1",
				},
			],
		};
		const standaloneEffect: EffectElement = {
			...timing,
			id: "e1",
			name: "Brightness",
			type: "effect",
			effectType: "effect-brightness",
			params: { bright: 0.1 },
		};
		const motionGauge: GaugeElement = {
			...timing,
			id: "g1",
			name: "Motion",
			type: "gauge",
			gaugeId: "motion-attitude",
			bindings: {},
			unitSystem: "metric",
			params: {},
		};

		const clipEffectsHtml = await renderWithLocale({
			locale: "en",
			node: (
				<ClipEffectsTab element={clipWithEffectAndMask} trackId="track-1" />
			),
		});
		expect(clipEffectsHtml).toContain('data-section-key="clip-effect:eff-1"');
		expect(clipEffectsHtml).toContain('data-state="open"');
		expect(clipEffectsHtml).toContain('aria-expanded="true"');

		const standaloneHtml = await renderWithLocale({
			locale: "en",
			node: (
				<StandaloneEffectTab element={standaloneEffect} trackId="track-1" />
			),
		});
		expect(standaloneHtml).toContain('data-section-key="standalone-effect:e1"');
		expect(standaloneHtml).toContain('data-state="open"');
		expect(standaloneHtml).toContain('aria-expanded="true"');

		const masksHtml = await renderWithLocale({
			locale: "en",
			node: <MasksTab element={clipWithEffectAndMask} trackId="track-1" />,
		});
		expect(masksHtml).toContain('data-section-key="mask-item:mask-1"');
		expect(masksHtml).toContain('data-state="open"');
		expect(masksHtml).toContain('aria-expanded="true"');

		const motionHtml = await renderWithLocale({
			locale: "en",
			node: <MotionAttitudeEditor element={motionGauge} trackId="track-1" />,
		});
		expect(motionHtml).toContain('data-section-key="g1:motion-source"');
		expect(motionHtml).toContain('data-section-key="g1:motion-observer"');
		expect(motionHtml).toContain('data-section-key="g1:motion-appearance"');
		expect(motionHtml.match(/data-state="open"/g)?.length).toBe(6); // 3 Sections + 3 SectionContents
	});

	test("provides localized active-tab collapse-all and expand-all tooltips across all nine locales", async () => {
		for (const locale of LOCALES) {
			const bag = await loadBundle(locale, "editor.panels");
			const collapseKey =
				bag["editor.panels.properties.tab_collapse_all_tooltip"];
			const expandKey = bag["editor.panels.properties.tab_expand_all_tooltip"];
			expect(
				collapseKey?.includes("{label}"),
				`${locale} missing collapse tooltip placeholder`,
			).toBe(true);
			expect(
				expandKey?.includes("{label}"),
				`${locale} missing expand tooltip placeholder`,
			).toBe(true);
		}
	});
});
