import PicoGL, {
    DrawCall,
    App as PicoApp,
    Program,
    Texture,
    UniformBuffer,
    VertexArray,
    VertexBuffer,
} from "picogl";

import { Camera, ProjectionType } from "../mapviewer/Camera";
import { MapManager } from "../mapviewer/MapManager";
import { DrawRange, newDrawRange } from "../mapviewer/webgl/DrawRange";
import { InteractType } from "../mapviewer/webgl/InteractType";
import { WebGLMapSquare } from "../mapviewer/webgl/WebGLMapSquare";
import { RenderDataWorkerPool } from "../mapviewer/worker/RenderDataWorkerPool";
import { RS_TO_RADIANS } from "../rs/MathConstants";
import { LocTypeLoader } from "../rs/config/loctype/LocTypeLoader";
import { SeqTypeLoader } from "../rs/config/seqtype/SeqTypeLoader";
import { EntityAnimData, EntityModelSpec } from "./EntityModelLoader";
import { FacePainter, PaintGeometry, PaintView } from "./FacePainter";
import { FAR_PLAYER_APPEARANCE, FAR_PLAYER_MODEL_KEY } from "./FarPlayers";
import { LiveEntity, LiveNpc, LivePlayer } from "./LiveEntity";
import { LiveWorld } from "./LiveWorld";
import {
    LOC_LAYER_GROUND,
    StaticLoc,
    StaticLocLookup,
    WorldState,
    getDrawnLocId,
    getLocKey,
    hidesStaticLoc,
} from "./WorldState";

const MAX_PENDING_BAKES = 6;
const MAX_INSTANCES = 4096;
// Baked frames are cheap to rebuild, GPU memory isn't. Over budget, pages not drawn for a couple
// of seconds are evicted (least recently drawn first). Player and npc pages count twice: their
// geometry is also kept in memory for sorting.
const MAX_PAGE_BYTES = 320 * 1024 * 1024;
const PAGE_IDLE_MS = 2000;
const EVICT_INTERVAL_MS = 500;
// Detail by distance from the camera, in tiles (a player is about 15px tall at 48 on a 1000px
// canvas), so a zoomed-out crowd bakes and draws few pages. Past DETAIL_DISTANCE players drop
// their own colours (from 24 while GPU memory is tight). Past POSE_DISTANCE every player is the
// same default body standing or walking, and npcs only idle.
const DETAIL_DISTANCE = 48;
const DETAIL_DISTANCE_LOW_MEMORY = 24;
const POSE_DISTANCE = 96;
// Players and npcs this near (in tiles) are drawn face by face in the client's paint order, nearest
// first up to a budget of faces a frame. The rest use the depth buffer alone, which lets bulky
// armour swallow amulets and the like.
const PAINT_DISTANCE = DETAIL_DISTANCE;
const MAX_PAINTED_FACES = 192 * 1024;
// Bodies whose centre is farther than this outside the view (in tiles) aren't worth sorting.
const PAINT_CULL_RADIUS = 5;
// Far entities step through their walk or idle anim at this many client cycles per frame.
const FAR_FRAME_CYCLES = 4;
const FAR_PLAYER_SPEC: EntityModelSpec = {
    kind: "player",
    appearance: FAR_PLAYER_APPEARANCE,
    leftHand: -1,
    rightHand: -1,
};

// One baked (model, seq): every frame of the animation in a single vertex/index buffer.
class EntityAnimPage {
    lastUsedAt: number = 0;

    constructor(
        readonly key: string,
        readonly interleavedBuffer: VertexBuffer,
        readonly indexBuffer: VertexBuffer,
        readonly vertexArray: VertexArray,
        readonly drawCall: DrawCall,
        readonly frames: DrawRange[],
        readonly framesAlpha: DrawRange[] | undefined,
        readonly frameHeights: Int16Array,
        readonly byteSize: number,
        // For drawing in paint order: the geometry to sort, and the vertices with the shared
        // painted index buffer.
        readonly geometry: PaintGeometry | undefined,
        readonly paintedVertexArray: VertexArray | undefined,
        readonly paintedDrawCall: DrawCall | undefined,
    ) {}

    delete(): void {
        this.vertexArray.delete();
        this.paintedVertexArray?.delete();
        this.interleavedBuffer.delete();
        this.indexBuffer.delete();
    }
}

type PageState = EntityAnimPage | "loading" | "failed";

type RenderItem = {
    page: EntityAnimPage;
    frame: number;
    x: number;
    y: number;
    z: number;
    yaw: number;
    plane: number;
    interactId: number;
    interactType: number;
    pitch: number;
    // Distance from the camera in tiles, for players and npcs that can be painted.
    paintDistance?: number;
};

// A roster player drawn this frame outside the streamed area, for the overlay to name.
export type FarPlayerLabel = {
    name: string;
    x: number;
    z: number;
    // Ground height and model height, in fine units (negative is up).
    groundY: number;
    height: number;
};

export type DrawFunction = (drawCall: DrawCall, drawRanges: number[][]) => void;

export class LiveEntityRenderer {
    pages: Map<string, PageState> = new Map();
    pageBytes: number = 0;
    pendingBakes: number = 0;

    items: RenderItem[] = [];
    farLabels: FarPlayerLabel[] = [];
    // Last pose drawn per entity, held while a new appearance or anim is still baking.
    lastDrawn: WeakMap<LiveEntity, { page: EntityAnimPage; frame: number }> = new WeakMap();
    // Draw order: items grouped by page, plus where each page's run starts in the data texture.
    pageRuns: { page: EntityAnimPage; start: number; count: number }[] = [];
    // Items drawn in the client's face order, nearest first; they lead the data texture. Each has
    // an index range in paintedIndices.
    painted: RenderItem[] = [];
    private paintedRanges: DrawRange[] = [];
    private paintedIndices: Int32Array = new Int32Array(0);
    private paintedIndexCount: number = 0;
    private paintedIndexBuffer?: VertexBuffer;
    private facePainter: FacePainter = new FacePainter();
    private paintView: PaintView = {
        dirX: 0,
        dirY: 0,
        dirZ: 0,
        eyeX: 0,
        eyeY: 0,
        eyeZ: 0,
        ortho: false,
    };

    data: Int32Array = new Int32Array(16 * 4);
    dataTexture?: Texture;

    showPlayers: boolean = true;
    showNpcs: boolean = true;

    // Zone state (dynamic locs, projectiles, map anims).
    worldState?: WorldState;
    locTypeLoader?: LocTypeLoader;
    getStaticLoc?: StaticLocLookup;
    // Reused render items for the zone state, so drawing it allocates nothing per frame.
    private itemPool: RenderItem[] = [];
    private itemPoolUsed: number = 0;
    private staticLoc: StaticLoc = { id: -1, shape: 0, angle: 0, raise: 0 };

    private now: number = 0;
    private lastEvictAt: number = 0;
    private cameraX: number = 0;
    private cameraY: number = 0;
    private cameraZ: number = 0;
    private detailDistance: number = DETAIL_DISTANCE;
    // Entities this frame and their squared distance from the camera, for nearest-first order.
    private order: LiveEntity[] = [];
    private orderDistance: Float64Array = new Float64Array(256);
    private orderIndex: Uint32Array = new Uint32Array(256);

    constructor(
        readonly app: PicoApp,
        readonly program: Program,
        readonly sceneUniformBuffer: UniformBuffer,
        readonly workerPool: RenderDataWorkerPool,
        readonly seqTypeLoader: SeqTypeLoader,
        readonly mapManager: MapManager<WebGLMapSquare>,
        readonly world: LiveWorld,
    ) {}

    // Ground height at a fine coord in the RS convention (negative is up), or undefined when the
    // map square isn't loaded. Bridges lift entities onto the level above, like the client.
    getGroundHeight(
        level: number,
        fineX: number,
        fineZ: number,
    ): { y: number; plane: number } | undefined {
        return getGroundHeight(this.mapManager, level, fineX, fineZ);
    }

    prepare(maxLevel: number, camera: Camera, renderDistance: number): void {
        this.items.length = 0;
        this.farLabels.length = 0;
        this.now = performance.now();
        this.cameraX = camera.getPosX();
        this.cameraY = camera.getPosY();
        this.cameraZ = camera.getPosZ();
        this.detailDistance =
            this.pageBytes > MAX_PAGE_BYTES * 0.75 ? DETAIL_DISTANCE_LOW_MEMORY : DETAIL_DISTANCE;

        // Nearest first, so they get the bake slots and instances before the crowd behind them.
        const order = this.order;
        order.length = 0;
        if (this.showPlayers) {
            for (const player of this.world.players.values()) {
                order.push(player);
            }
        }
        if (this.showNpcs) {
            for (const npc of this.world.npcs.values()) {
                order.push(npc);
            }
        }
        const count = order.length;
        if (this.orderIndex.length < count) {
            this.orderDistance = new Float64Array(count * 2);
            this.orderIndex = new Uint32Array(count * 2);
        }
        const distance = this.orderDistance;
        for (let i = 0; i < count; i++) {
            const dx = order[i].x / 128 - this.cameraX;
            const dz = order[i].z / 128 - this.cameraZ;
            distance[i] = dx * dx + dz * dz;
            this.orderIndex[i] = i;
        }
        const index = this.orderIndex.subarray(0, count).sort((a, b) => distance[a] - distance[b]);
        for (let i = 0; i < count; i++) {
            this.addEntity(order[index[i]], maxLevel);
        }
        order.length = 0;

        if (this.showPlayers) {
            this.addFarPlayers(maxLevel, renderDistance);
        }

        this.itemPoolUsed = 0;
        if (this.worldState) {
            this.addWorldState(this.worldState, maxLevel, renderDistance);
        }

        this.paintItems(camera);
        this.buildRuns();
        this.uploadData();
        this.evictPages();
    }

    private addEntity(e: LiveEntity, maxLevel: number): void {
        if (e.level > maxLevel || this.items.length >= MAX_INSTANCES) {
            return;
        }
        const ground = this.getGroundHeight(e.level, e.x, e.z);
        if (!ground) {
            return;
        }
        const distance = Math.hypot(
            e.x / 128 - this.cameraX,
            ground.y / 128 - this.cameraY,
            e.z / 128 - this.cameraZ,
        );

        const isPlayer = e instanceof LivePlayer;
        const interactType = isPlayer ? InteractType.LIVE_PLAYER : InteractType.LIVE_NPC;

        let page: EntityAnimPage | undefined;
        let frame: number;
        if (distance >= POSE_DISTANCE) {
            // Far away: players share the default body standing or walking (like players outside
            // the streamed area) and npcs only idle, so a crowd draws from a few pages.
            if (isPlayer) {
                page = this.getFarPlayerPage(
                    e.secondaryAnim !== e.readyanim && e.secondaryAnim !== e.turnanim,
                );
            } else {
                const npcType = (e as LiveNpc).npcType.id;
                page = this.requestPage(
                    "n" + npcType + "@" + e.readyanim,
                    { kind: "npc", npcType },
                    e.readyanim,
                );
            }
            frame = page
                ? (Math.floor(this.world.loopCycle / FAR_FRAME_CYCLES) + e.id) % page.frames.length
                : 0;
        } else {
            // The client shows the primary anim over movement (we skip walkmerge blending).
            let seqId = e.secondaryAnim;
            frame = e.secondaryAnimFrame;
            if (e.primaryAnim !== -1 && e.primaryAnimDelay === 0) {
                seqId = e.primaryAnim;
                frame = e.primaryAnimFrame;
            }
            const model = this.getModelKey(e, seqId, distance);
            if (!model) {
                return;
            }
            page = this.requestPage(model.key + "@" + seqId, model.spec, seqId);
            if (!page && e.readyanim !== -1 && seqId !== e.readyanim) {
                // Still baking: hold the idle pose instead of popping out.
                const idle = this.getModelKey(e, e.readyanim, distance);
                page = idle
                    ? this.requestPage(idle.key + "@" + e.readyanim, idle.spec, e.readyanim)
                    : undefined;
                frame = 0;
            }
        }
        if (!page) {
            // New body (e.g. just equipped something) not baked yet: keep the last pose.
            const last = this.lastDrawn.get(e);
            if (last && this.pages.get(last.page.key) === last.page) {
                page = last.page;
                frame = last.frame;
            }
        }
        if (page) {
            frame = Math.min(Math.max(frame, 0), page.frames.length - 1);
            page.lastUsedAt = this.now;
            this.lastDrawn.set(e, { page, frame });
            e.height = page.frameHeights[frame] || e.height;
            this.items.push({
                page,
                frame,
                x: e.x,
                y: ground.y,
                z: e.z,
                yaw: e.yaw,
                plane: ground.plane,
                interactId: e.id,
                interactType,
                pitch: 0,
                paintDistance: distance,
            });
        }

        if (e.spotanimId !== -1 && e.spotanimFrame >= 0) {
            const spot = this.world.spotAnimTypeLoader?.load(e.spotanimId);
            if (spot) {
                const spotSeq = spot.sequenceId;
                const page = this.requestPage(
                    "s" + e.spotanimId + "@" + spotSeq,
                    { kind: "spot", spotAnim: e.spotanimId },
                    spotSeq,
                );
                if (page) {
                    page.lastUsedAt = this.now;
                    this.items.push({
                        page,
                        frame: Math.min(e.spotanimFrame, page.frames.length - 1),
                        x: e.x,
                        y: ground.y - e.spotanimHeight,
                        z: e.z,
                        yaw: e.yaw,
                        plane: ground.plane,
                        interactId: e.id,
                        interactType,
                        pitch: 0,
                    });
                }
            }
        }
    }

    private pushItem(
        page: EntityAnimPage,
        frame: number,
        x: number,
        y: number,
        z: number,
        yaw: number,
        pitch: number,
        plane: number,
        interactId: number,
        interactType: number,
    ): void {
        if (this.items.length >= MAX_INSTANCES) {
            return;
        }
        let item = this.itemPool[this.itemPoolUsed];
        if (!item) {
            item = { page, frame, x, y, z, yaw, plane, interactId, interactType, pitch };
            this.itemPool.push(item);
        }
        this.itemPoolUsed++;
        page.lastUsedAt = this.now;
        item.page = page;
        item.frame = Math.min(Math.max(frame, 0), page.frames.length - 1);
        item.x = x;
        item.y = y;
        item.z = z;
        item.yaw = yaw;
        item.pitch = pitch;
        item.plane = plane;
        item.interactId = interactId;
        item.interactType = interactType;
        this.items.push(item);
    }

    private isOutOfRange(fineX: number, fineZ: number, renderDistance: number): boolean {
        return (
            Math.abs(fineX / 128 - this.cameraX) > renderDistance ||
            Math.abs(fineZ / 128 - this.cameraZ) > renderDistance
        );
    }

    // What a logged-in player sees of the zones besides players and npcs: changed and added
    // locs, map anims and projectiles, each on the view's floors only.
    private addWorldState(state: WorldState, maxLevel: number, renderDistance: number): void {
        for (const loc of state.locs.values()) {
            if (loc.level > maxLevel || this.items.length >= MAX_INSTANCES) {
                continue;
            }
            const found = this.getStaticLoc?.(loc.x, loc.z, loc.level, loc.layer, this.staticLoc);
            const staticLoc = found ? this.staticLoc : undefined;
            const id = getDrawnLocId(loc, staticLoc);
            if (id === -1) {
                continue;
            }
            const locType = this.locTypeLoader?.load(id);
            if (!locType) {
                continue;
            }
            const rotated = loc.angle === 1 || loc.angle === 3;
            const sizeX = rotated ? locType.sizeY : locType.sizeX;
            const sizeZ = rotated ? locType.sizeX : locType.sizeY;
            const fineX = (loc.x << 7) + (sizeX << 6);
            const fineZ = (loc.z << 7) + (sizeZ << 6);
            if (this.isOutOfRange(fineX, fineZ, renderDistance)) {
                continue;
            }
            const ground = this.getGroundHeight(loc.level, fineX, fineZ);
            if (!ground) {
                continue;
            }
            const seqId = loc.seq ? loc.seq.id : -1;
            let frame = loc.seq ? loc.animFrame : 0;
            let page = this.requestLocPage(id, loc.shape, loc.angle, seqId);
            if (!page && seqId !== -1) {
                // Anim still baking: show the loc unanimated meanwhile.
                page = this.requestLocPage(id, loc.shape, loc.angle, -1);
                frame = 0;
            }
            if (page) {
                const { y, plane } = ground;
                this.pushItem(page, frame, fineX, y, fineZ, 0, 0, plane, id, InteractType.LOC);
            }
        }

        for (const anim of state.mapAnims) {
            if (!anim.placed || anim.level > maxLevel || state.loopCycle < anim.startCycle) {
                continue;
            }
            if (this.isOutOfRange(anim.x, anim.z, renderDistance)) {
                continue;
            }
            const page = this.getSpotPage(anim.spotAnim);
            const ground = page && this.getGroundHeight(anim.level, anim.x, anim.z);
            if (page && ground) {
                const { x, y, z } = anim;
                const frame = anim.animFrame;
                this.pushItem(page, frame, x, y, z, 0, 0, ground.plane, 0, InteractType.NONE);
            }
        }

        for (const proj of state.projectiles) {
            if (!proj.placed || !proj.mobile || proj.level > maxLevel) {
                continue;
            }
            const x = proj.x | 0;
            const z = proj.z | 0;
            if (this.isOutOfRange(x, z, renderDistance)) {
                continue;
            }
            const page = this.getSpotPage(proj.spotAnim);
            if (page) {
                const y = proj.y | 0;
                const { yaw, pitch, level } = proj;
                const frame = proj.animFrame;
                this.pushItem(page, frame, x, y, z, yaw, pitch, level, 0, InteractType.NONE);
            }
        }
    }

    // Page keys are built only when the page isn't cached yet, to keep the per-frame path lean.
    private locPageKeys: Map<number, string> = new Map();

    private requestLocPage(
        id: number,
        shape: number,
        angle: number,
        seqId: number,
    ): EntityAnimPage | undefined {
        // (id, shape, angle, seq) packed: id < 2^16, shape < 32, angle < 4, seq + 1 < 2^16.
        const packed = (((seqId + 1) * 32 + shape) * 4 + angle) * 65536 + id;
        let key = this.locPageKeys.get(packed);
        if (key === undefined) {
            key = "l" + id + ":" + shape + ":" + angle + "@" + seqId;
            this.locPageKeys.set(packed, key);
        }
        const state = this.pages.get(key);
        if (state instanceof EntityAnimPage) {
            return state;
        }
        return this.requestPage(key, { kind: "loc", loc: id, shape, angle }, seqId);
    }

    private spotPageKeys: Map<number, string> = new Map();

    private getSpotPage(spotAnim: number): EntityAnimPage | undefined {
        let key = this.spotPageKeys.get(spotAnim);
        const spot = this.world.spotAnimTypeLoader?.load(spotAnim);
        if (!spot) {
            return undefined;
        }
        if (key === undefined) {
            key = "s" + spotAnim + "@" + spot.sequenceId;
            this.spotPageKeys.set(spotAnim, key);
        }
        const state = this.pages.get(key);
        if (state instanceof EntityAnimPage) {
            return state;
        }
        return this.requestPage(key, { kind: "spot", spotAnim }, spot.sequenceId);
    }

    // Online players outside the streamed area, from the roster: all share one default body
    // that stands or walks, gliding between roster updates.
    private addFarPlayers(maxLevel: number, renderDistance: number): void {
        const far = this.world.far;
        if (far.players.size === 0) {
            return;
        }
        const idle = this.getFarPlayerPage(false);
        if (!idle) {
            return;
        }
        const walk = this.getFarPlayerPage(true) ?? idle;
        const loopCycle = this.world.loopCycle;
        const t = far.getProgress(loopCycle);
        for (const p of far.players.values()) {
            if (this.items.length >= MAX_INSTANCES) {
                break;
            }
            if (p.level > maxLevel || this.world.players.has(p.slot)) {
                continue;
            }
            const x = Math.round(p.fromX + (p.toX - p.fromX) * t);
            const z = Math.round(p.fromZ + (p.toZ - p.fromZ) * t);
            if (
                Math.abs(x / 128 - this.cameraX) > renderDistance ||
                Math.abs(z / 128 - this.cameraZ) > renderDistance
            ) {
                continue;
            }
            const ground = this.getGroundHeight(p.level, x, z);
            if (!ground) {
                continue;
            }
            const page = far.isMoving(p, t) ? walk : idle;
            const frame = (Math.floor(loopCycle / FAR_FRAME_CYCLES) + p.slot) % page.frames.length;
            page.lastUsedAt = this.now;
            this.items.push({
                page,
                frame,
                x,
                y: ground.y,
                z,
                yaw: p.yaw,
                plane: ground.plane,
                interactId: p.slot,
                interactType: InteractType.LIVE_PLAYER,
                pitch: 0,
            });
            this.farLabels.push({
                name: p.name,
                x,
                z,
                groundY: ground.y,
                height: page.frameHeights[frame],
            });
        }
    }

    // The default body every far player shares, walking or standing (standing while the walk
    // is still baking).
    private getFarPlayerPage(walking: boolean): EntityAnimPage | undefined {
        const seqId = walking ? FAR_PLAYER_APPEARANCE.walkAnim : FAR_PLAYER_APPEARANCE.readyAnim;
        const page = this.requestPage(
            "p" + FAR_PLAYER_MODEL_KEY + "@" + seqId,
            FAR_PLAYER_SPEC,
            seqId,
        );
        return page ?? (walking ? this.getFarPlayerPage(false) : undefined);
    }

    // Which body to draw: npc type, or player appearance plus any held-item swap the seq makes.
    private getModelKey(
        e: LiveEntity,
        seqId: number,
        distance: number,
    ): { key: string; spec: EntityModelSpec } | undefined {
        if (e instanceof LiveNpc) {
            return { key: "n" + e.npcType.id, spec: { kind: "npc", npcType: e.npcType.id } };
        }
        const player = e as LivePlayer;
        if (!player.appearance) {
            return undefined;
        }
        let leftHand = -1;
        let rightHand = -1;
        if (seqId !== -1 && seqId === player.primaryAnim) {
            const seq = this.seqTypeLoader.load(seqId);
            leftHand = seq.leftHandItem;
            rightHand = seq.rightHandItem;
        }
        const far = distance > this.detailDistance;
        const appearance = far ? player.lodAppearance! : player.appearance;
        const modelKey = far ? player.lodModelKey : player.modelKey;
        return {
            key:
                "p" +
                modelKey +
                (leftHand >= 0 || rightHand >= 0 ? `|${leftHand}|${rightHand}` : ""),
            spec: { kind: "player", appearance, leftHand, rightHand },
        };
    }

    private requestPage(
        key: string,
        spec: EntityModelSpec,
        seqId: number,
    ): EntityAnimPage | undefined {
        const state = this.pages.get(key);
        if (state instanceof EntityAnimPage) {
            return state;
        }
        if (state || this.pendingBakes >= MAX_PENDING_BAKES) {
            return undefined;
        }

        this.pages.set(key, "loading");
        this.pendingBakes++;
        this.workerPool
            .queueEntityAnim({ key, spec, seqId })
            .then((data) => {
                if (this.pages.get(key) !== "loading") {
                    return;
                }
                if (!data || data.indices.length === 0) {
                    this.pages.set(key, "failed");
                    return;
                }
                this.pages.set(key, this.createPage(data));
            })
            .catch((e) => {
                console.error("Failed baking live entity", key, e);
                this.pages.set(key, "failed");
            })
            .finally(() => {
                this.pendingBakes--;
            });
        return undefined;
    }

    private createPage(data: EntityAnimData): EntityAnimPage {
        const interleavedBuffer = this.app.createInterleavedBuffer(12, data.vertices);
        const indexBuffer = this.app.createIndexBuffer(PicoGL.UNSIGNED_INT, data.indices);
        const createVertexArray = (indices: VertexBuffer) =>
            this.app
                .createVertexArray()
                .vertexAttributeBuffer(0, interleavedBuffer, {
                    type: PicoGL.UNSIGNED_INT,
                    size: 3,
                    stride: 12,
                    integer: true as any,
                })
                .indexBuffer(indices);
        const createDrawCall = (vertexArray: VertexArray) =>
            this.app
                .createDrawCall(this.program, vertexArray)
                .uniformBlock("SceneUniforms", this.sceneUniformBuffer);
        const vertexArray = createVertexArray(indexBuffer);
        const drawCall = createDrawCall(vertexArray);
        let byteSize = data.vertices.byteLength + data.indices.byteLength;

        let geometry: PaintGeometry | undefined;
        let paintedVertexArray: VertexArray | undefined;
        let paintedDrawCall: DrawCall | undefined;
        if (data.facePriorities) {
            const { buffer, byteOffset, byteLength } = data.vertices;
            geometry = {
                vertices: new Uint32Array(buffer, byteOffset, byteLength / 4),
                indices: data.indices,
                priorities: data.facePriorities,
            };
            paintedVertexArray = createVertexArray(this.getPaintedIndexBuffer());
            paintedDrawCall = createDrawCall(paintedVertexArray);
            // Held twice: on the GPU and here.
            byteSize = byteSize * 2 + data.facePriorities.byteLength;
        }
        this.pageBytes += byteSize;
        return new EntityAnimPage(
            data.key,
            interleavedBuffer,
            indexBuffer,
            vertexArray,
            drawCall,
            data.frames,
            data.framesAlpha,
            data.frameHeights,
            byteSize,
            geometry,
            paintedVertexArray,
            paintedDrawCall,
        );
    }

    private getPaintedIndexBuffer(): VertexBuffer {
        if (!this.paintedIndexBuffer) {
            this.paintedIndices = new Int32Array(MAX_PAINTED_FACES * 3);
            this.paintedIndexBuffer = this.app.createIndexBuffer(
                PicoGL.UNSIGNED_INT,
                3,
                this.paintedIndices,
                PicoGL.DYNAMIC_DRAW,
            );
        }
        return this.paintedIndexBuffer;
    }

    // Moves the nearest bodies from items to painted, with their faces sorted for this view.
    private paintItems(camera: Camera): void {
        const { items, painted } = this;
        painted.length = 0;
        this.paintedRanges.length = 0;
        this.paintedIndexCount = 0;

        // The camera looks along -z in view space, whose z axis is the view matrix's third row.
        const m = camera.viewMatrix;
        const dirX = -m[2];
        const dirY = -m[6];
        const dirZ = -m[10];
        const view = this.paintView;
        view.dirY = dirY;
        view.ortho = camera.projectionType === ProjectionType.ORTHO;

        let kept = 0;
        for (const item of items) {
            const { geometry, frames, framesAlpha } = item.page;
            const opaque = frames[item.frame];
            const alpha = framesAlpha?.[item.frame];
            const elements = opaque[1] + (alpha ? alpha[1] : 0);
            if (
                !geometry ||
                item.paintDistance === undefined ||
                item.paintDistance > PAINT_DISTANCE ||
                elements === 0 ||
                this.paintedIndexCount + elements > this.paintedIndices.length ||
                !camera.frustum.intersectsSphere(
                    item.x / 128,
                    item.y / 128,
                    item.z / 128,
                    PAINT_CULL_RADIUS,
                )
            ) {
                items[kept++] = item;
                continue;
            }

            // Into the model's space: undo the shader's yaw.
            const yaw = item.yaw * RS_TO_RADIANS;
            const sin = Math.sin(yaw);
            const cos = Math.cos(yaw);
            const eyeX = this.cameraX * 128 - item.x;
            const eyeZ = this.cameraZ * 128 - item.z;
            view.dirX = dirX * cos - dirZ * sin;
            view.dirZ = dirX * sin + dirZ * cos;
            view.eyeX = eyeX * cos - eyeZ * sin;
            view.eyeY = this.cameraY * 128 - item.y;
            view.eyeZ = eyeX * sin + eyeZ * cos;

            // The frame's opaque and transparent faces are baked one after the other.
            const start = this.paintedIndexCount;
            this.paintedIndexCount = this.facePainter.paint(
                geometry,
                opaque[0] / 4,
                elements,
                view,
                this.paintedIndices,
                start,
            );
            painted.push(item);
            this.paintedRanges.push(newDrawRange(start * 4, this.paintedIndexCount - start));
        }
        items.length = kept;

        if (this.paintedIndexCount > 0) {
            this.getPaintedIndexBuffer().data(
                this.paintedIndices.subarray(0, this.paintedIndexCount),
            );
        }
    }

    private buildRuns(): void {
        const byPage = new Map<EntityAnimPage, RenderItem[]>();
        for (const item of this.items) {
            const list = byPage.get(item.page);
            if (list) {
                list.push(item);
            } else {
                byPage.set(item.page, [item]);
            }
        }

        this.pageRuns.length = 0;
        this.items.length = 0;
        for (const [page, list] of byPage) {
            const start = this.painted.length + this.items.length;
            this.pageRuns.push({ page, start, count: list.length });
            for (const item of list) {
                this.items.push(item);
            }
        }
    }

    private uploadData(): void {
        const paintedCount = this.painted.length;
        const count = paintedCount + this.items.length;
        const texels = Math.max(count * 2, 1);
        const rows = Math.ceil(texels / 16);
        if (this.data.length < rows * 16 * 4) {
            this.data = new Int32Array(Math.ceil(rows * 1.5) * 16 * 4);
        }
        const data = this.data;
        for (let i = 0; i < count; i++) {
            const item = i < paintedCount ? this.painted[i] : this.items[i - paintedCount];
            const offset = i * 8;
            data[offset] = item.x;
            data[offset + 1] = item.y;
            data[offset + 2] = item.z;
            data[offset + 3] = (item.yaw & 0x7ff) | (item.plane << 11);
            data[offset + 4] = item.interactId;
            data[offset + 5] = item.interactType;
            data[offset + 6] = item.pitch;
            data[offset + 7] = 0;
        }

        this.dataTexture?.delete();
        this.dataTexture = this.app.createTexture2D(data.subarray(0, rows * 16 * 4), 16, rows, {
            internalFormat: PicoGL.RGBA32I,
            minFilter: PicoGL.NEAREST,
            magFilter: PicoGL.NEAREST,
        });
    }

    render(
        transparent: boolean,
        textureArray: Texture,
        textureMaterials: Texture,
        draw: DrawFunction,
    ): void {
        if (!this.dataTexture) {
            return;
        }
        for (const run of this.pageRuns) {
            const frames = transparent ? run.page.framesAlpha : run.page.frames;
            if (!frames) {
                continue;
            }
            const ranges: number[][] = [];
            for (let i = 0; i < run.count; i++) {
                ranges.push(frames[this.items[run.start - this.painted.length + i].frame]);
            }
            const drawCall = run.page.drawCall
                .uniform("u_entityDataOffset", run.start)
                .texture("u_entityData", this.dataTexture)
                .texture("u_textures", textureArray)
                .texture("u_textureMaterials", textureMaterials)
                .drawRanges(...ranges);
            draw(drawCall, ranges);
        }
    }

    // Draws the painted bodies, farthest first. Each paints its faces over one another in client
    // order, tested only against the depth of what is already drawn, then adds its own depth.
    // Needs blending on: transparent faces are painted in turn with the rest.
    renderPainted(textureArray: Texture, textureMaterials: Texture, draw: DrawFunction): void {
        const { painted, paintedRanges, dataTexture } = this;
        if (!dataTexture) {
            return;
        }
        let end = painted.length;
        while (end > 0) {
            // Bodies on the very same spot count as one, or they would show through each other.
            let start = end - 1;
            while (start > 0 && isSameSpot(painted[start - 1], painted[start])) {
                start--;
            }
            for (const depthOnly of [false, true]) {
                this.app.depthMask(depthOnly);
                this.app.colorMask(!depthOnly, !depthOnly, !depthOnly, !depthOnly);
                for (let i = end - 1; i >= start; i--) {
                    const ranges = [paintedRanges[i]];
                    const drawCall = painted[i].page
                        .paintedDrawCall!.uniform("u_entityDataOffset", i)
                        .texture("u_entityData", dataTexture)
                        .texture("u_textures", textureArray)
                        .texture("u_textureMaterials", textureMaterials)
                        .drawRanges(...ranges);
                    draw(drawCall, ranges);
                }
            }
            end = start;
        }
        this.app.depthMask(true);
        this.app.colorMask(true, true, true, true);
    }

    private evictPages(): void {
        if (this.pageBytes <= MAX_PAGE_BYTES || this.now - this.lastEvictAt < EVICT_INTERVAL_MS) {
            return;
        }
        this.lastEvictAt = this.now;
        const idle: EntityAnimPage[] = [];
        for (const page of this.pages.values()) {
            if (page instanceof EntityAnimPage && this.now - page.lastUsedAt > PAGE_IDLE_MS) {
                idle.push(page);
            }
        }
        idle.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
        for (const page of idle) {
            if (this.pageBytes <= MAX_PAGE_BYTES * 0.75) {
                break;
            }
            page.delete();
            this.pages.delete(page.key);
            this.pageBytes -= page.byteSize;
        }
    }

    getPageCount(): number {
        let count = 0;
        for (const page of this.pages.values()) {
            if (page instanceof EntityAnimPage) {
                count++;
            }
        }
        return count;
    }

    delete(): void {
        for (const page of this.pages.values()) {
            if (page instanceof EntityAnimPage) {
                page.delete();
            }
        }
        this.pages.clear();
        this.pageBytes = 0;
        this.painted.length = 0;
        this.paintedIndexBuffer?.delete();
        this.paintedIndexBuffer = undefined;
        this.dataTexture?.delete();
        this.dataTexture = undefined;
    }
}

function isSameSpot(a: RenderItem, b: RenderItem): boolean {
    return a.x === b.x && a.z === b.z && a.y === b.y;
}

export function getGroundHeight(
    mapManager: MapManager<WebGLMapSquare>,
    level: number,
    fineX: number,
    fineZ: number,
): { y: number; plane: number } | undefined {
    const tileX = fineX >> 7;
    const tileZ = fineZ >> 7;
    const map = mapManager.getMap(tileX >> 6, tileZ >> 6);
    if (!map || !map.heightMapData) {
        return undefined;
    }
    const localX = tileX & 63;
    const localZ = tileZ & 63;
    let plane = level;
    if (plane < 3 && (map.getTileRenderFlag(1, localX, localZ) & 0x2) === 2) {
        plane++;
    }
    const y = map.getHeightInterp(plane, fineX & 0x1fff, fineZ & 0x1fff);
    return { y, plane };
}
