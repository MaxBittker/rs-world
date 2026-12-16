import { VertexBuffer } from "../mapviewer/webgl/buffer/VertexBuffer";
import { FacePainter, PaintGeometry, PaintView } from "./FacePainter";

// Faces square to a camera at the origin looking along +z: [priority, depth, faces away].
function build(faces: [number, number, boolean?][]): PaintGeometry {
    const vertexBuf = new VertexBuffer(16);
    const indices: number[] = [];
    for (const [, z, away] of faces) {
        const add = (x: number, y: number) =>
            vertexBuf.addVertex(x, y, z, 0, 0xff, 0, 0, -1, 0, false);
        const a = add(0, 0);
        const b = add(10, 0);
        const c = add(0, 10);
        indices.push(...(away ? [a, b, c] : [a, c, b]));
    }
    return {
        vertices: new Uint32Array(vertexBuf.byteArray().slice().buffer),
        indices: new Int32Array(indices),
        priorities: new Uint8Array(faces.map(([priority]) => priority)),
    };
}

const VIEW: PaintView = { dirX: 0, dirY: 0, dirZ: 1, eyeX: 0, eyeY: 0, eyeZ: 0, ortho: false };

function paint(faces: [number, number, boolean?][], view: PaintView = VIEW): number[] {
    const geometry = build(faces);
    const out = new Int32Array(geometry.indices.length);
    const end = new FacePainter().paint(geometry, 0, geometry.indices.length, view, out, 0);
    const order: number[] = [];
    for (let i = 0; i < end; i += 3) {
        order.push(out[i] / 3);
    }
    return order;
}

test("a higher priority paints over nearer faces", () => {
    // An amulet (6) behind the front of a platebody (3).
    expect(
        paint([
            [6, 110],
            [3, 100],
        ]),
    ).toEqual([1, 0]);
});

test("faces of one priority paint far to near, ties in model order", () => {
    expect(
        paint([
            [1, 100],
            [1, 120],
            [1, 110],
            [1, 110],
        ]),
    ).toEqual([1, 2, 3, 0]);
});

test("back faces are dropped", () => {
    const faces: [number, number, boolean?][] = [
        [1, 100],
        [1, 110, true],
    ];
    expect(paint(faces)).toEqual([0]);
    expect(paint(faces, { ...VIEW, ortho: true })).toEqual([0]);
});

test("priority 10 and 11 slot in by depth against the groups they may cover", () => {
    expect(
        paint([
            [1, 120],
            [3, 110],
            [6, 100],
            [10, 130], // behind 1: first
            [10, 115], // behind 3: before it
            [10, 105], // behind 6: after 4, before 5
            [11, 90], // in front of everything: last
        ]),
    ).toEqual([3, 0, 4, 1, 5, 2, 6]);
});

test("with no fixed-priority faces to compare against, 10 and 11 all paint", () => {
    expect(
        paint([
            [11, 100],
            [10, 100],
        ]),
    ).toEqual([1, 0]);
});
