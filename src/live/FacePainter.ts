// The game client has no z-buffer. It paints a model's faces back to front, grouped by the
// render priority the artist gave each face, so an amulet goes over a platebody whichever is
// nearer. This is that face order, ported from Model.render2 (rs-sdk webclient).

const PRIORITY_COUNT = 12;

// A baked page's geometry as uploaded to the GPU, kept for sorting.
export type PaintGeometry = {
    // 3 packed words per vertex (see VertexBuffer).
    vertices: Uint32Array;
    indices: Int32Array;
    // Per face, in index order.
    priorities: Uint8Array;
};

// The view in a model's own space (fine units, y down).
export type PaintView = {
    // Unit vector the camera looks along.
    dirX: number;
    dirY: number;
    dirZ: number;
    // Camera position. Unused when orthographic.
    eyeX: number;
    eyeY: number;
    eyeZ: number;
    ortho: boolean;
};

export class FacePainter {
    // Front faces: where each starts in the indices, its depth, and their order far to near.
    private faces: Int32Array = new Int32Array(0);
    private depths: Int32Array = new Int32Array(0);
    private order: Int32Array = new Int32Array(0);
    // Face slots grouped by priority, each group far to near.
    private grouped: Int32Array = new Int32Array(0);
    private buckets: Int32Array = new Int32Array(1024);
    private groupStart: Int32Array = new Int32Array(PRIORITY_COUNT + 1);
    private groupNext: Int32Array = new Int32Array(PRIORITY_COUNT);
    private depthSum: Float64Array = new Float64Array(PRIORITY_COUNT);

    // Writes the front faces of the index range [start, start + count) in paint order to `out`
    // at `outPos`, and returns the position after them.
    paint(
        geometry: PaintGeometry,
        start: number,
        count: number,
        view: PaintView,
        out: Int32Array,
        outPos: number,
    ): number {
        const { indices, priorities } = geometry;
        this.ensureFaces(count / 3);
        const faceCount = this.collectFrontFaces(geometry, start, count, view);
        if (faceCount === 0) {
            return outPos;
        }
        this.sortByDepth(faceCount);

        const { faces, depths, order, grouped, groupStart, groupNext, depthSum } = this;
        groupStart.fill(0);
        depthSum.fill(0);
        for (let i = 0; i < faceCount; i++) {
            const priority = priorities[faces[i] / 3];
            groupStart[priority + 1]++;
            depthSum[priority] += depths[i];
        }
        for (let p = 0; p < PRIORITY_COUNT; p++) {
            groupStart[p + 1] += groupStart[p];
            groupNext[p] = groupStart[p];
        }
        for (let i = 0; i < faceCount; i++) {
            const slot = order[i];
            grouped[groupNext[priorities[faces[slot] / 3]]++] = slot;
        }

        // Priorities 0-9 paint in turn. 10 and 11 (mostly limbs) have no fixed place: before 0, 3
        // and 5, those farther than the average of the group about to be covered go down first.
        const averageDepth = (a: number, b: number): number => {
            const n = groupStart[a + 1] - groupStart[a] + groupStart[b + 1] - groupStart[b];
            return n > 0 ? Math.trunc((depthSum[a] + depthSum[b]) / n) : -1;
        };
        const average12 = averageDepth(1, 2);
        const average34 = averageDepth(3, 4);
        const average68 = averageDepth(6, 8);

        const emit = (slot: number) => {
            const index = faces[slot];
            out[outPos++] = indices[index];
            out[outPos++] = indices[index + 1];
            out[outPos++] = indices[index + 2];
        };
        // 10 then 11, as one queue.
        let floating = groupStart[10];
        const floatingEnd = groupStart[12];
        const emitFloatingBeyond = (depth: number) => {
            while (floating < floatingEnd && depths[grouped[floating]] > depth) {
                emit(grouped[floating++]);
            }
        };
        for (let p = 0; p < 10; p++) {
            if (p === 0) {
                emitFloatingBeyond(average12);
            } else if (p === 3) {
                emitFloatingBeyond(average34);
            } else if (p === 5) {
                emitFloatingBeyond(average68);
            }
            for (let i = groupStart[p]; i < groupStart[p + 1]; i++) {
                emit(grouped[i]);
            }
        }
        emitFloatingBeyond(-1);
        return outPos;
    }

    private ensureFaces(count: number): void {
        if (this.faces.length < count) {
            const size = Math.ceil(count * 1.5);
            this.faces = new Int32Array(size);
            this.depths = new Int32Array(size);
            this.order = new Int32Array(size);
            this.grouped = new Int32Array(size);
        }
    }

    // Fills faces and depths (whole fine units from the nearest face), dropping back faces.
    private collectFrontFaces(
        geometry: PaintGeometry,
        start: number,
        count: number,
        view: PaintView,
    ): number {
        const { vertices, indices } = geometry;
        const { faces, depths } = this;
        const { dirX, dirY, dirZ, eyeX, eyeY, eyeZ, ortho } = view;
        let n = 0;
        let minDepth = Infinity;
        for (let i = start; i < start + count; i += 3) {
            const a = indices[i] * 3;
            const b = indices[i + 1] * 3;
            const c = indices[i + 2] * 3;
            const ax = (vertices[a] >>> 17) - 0x4000;
            const ay = 0x4000 - (vertices[a + 1] & 0x7fff);
            const az = (vertices[a + 2] >>> 17) - 0x4000;
            const bx = (vertices[b] >>> 17) - 0x4000;
            const by = 0x4000 - (vertices[b + 1] & 0x7fff);
            const bz = (vertices[b + 2] >>> 17) - 0x4000;
            const cx = (vertices[c] >>> 17) - 0x4000;
            const cy = 0x4000 - (vertices[c + 1] & 0x7fff);
            const cz = (vertices[c + 2] >>> 17) - 0x4000;

            const abx = ax - bx;
            const aby = ay - by;
            const abz = az - bz;
            const cbx = cx - bx;
            const cby = cy - by;
            const cbz = cz - bz;
            const nx = aby * cbz - abz * cby;
            const ny = abz * cbx - abx * cbz;
            const nz = abx * cby - aby * cbx;
            const facing = ortho
                ? nx * dirX + ny * dirY + nz * dirZ
                : nx * (ax - eyeX) + ny * (ay - eyeY) + nz * (az - eyeZ);
            if (facing <= 0) {
                continue;
            }

            const depth = Math.floor(
                ((ax + bx + cx) * dirX + (ay + by + cy) * dirY + (az + bz + cz) * dirZ) / 3,
            );
            if (depth < minDepth) {
                minDepth = depth;
            }
            faces[n] = i;
            depths[n] = depth;
            n++;
        }
        for (let i = 0; i < n; i++) {
            depths[i] -= minDepth;
        }
        return n;
    }

    // Counting sort, farthest first; faces at the same depth keep the model's order.
    private sortByDepth(faceCount: number): void {
        const { depths, order } = this;
        let maxDepth = 0;
        for (let i = 0; i < faceCount; i++) {
            if (depths[i] > maxDepth) {
                maxDepth = depths[i];
            }
        }
        if (this.buckets.length <= maxDepth) {
            this.buckets = new Int32Array((maxDepth + 1) * 2);
        }
        const buckets = this.buckets;
        buckets.fill(0, 0, maxDepth + 1);
        for (let i = 0; i < faceCount; i++) {
            buckets[depths[i]]++;
        }
        let next = 0;
        for (let depth = maxDepth; depth >= 0; depth--) {
            const n = buckets[depth];
            buckets[depth] = next;
            next += n;
        }
        for (let i = 0; i < faceCount; i++) {
            order[buckets[depths[i]]++] = i;
        }
    }
}
