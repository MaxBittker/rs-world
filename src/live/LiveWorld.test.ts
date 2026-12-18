import { LiveWorld } from "./LiveWorld";

// 1 shows npc 2 to a player who hasn't started the quest, 3 shows them nothing.
const TYPES: Record<number, any> = {
    1: { id: 1, name: "Base", combatLevel: 1, transforms: [2, -1], transform: () => TYPES[2] },
    2: { id: 2, name: "Dr Fenkenstrain", combatLevel: -1 },
    3: {
        id: 3,
        name: "Lord Rologarth",
        combatLevel: 1,
        transforms: [-1],
        transform: () => undefined,
    },
    4: { id: 4, name: "Banshee", combatLevel: 23 },
};

function npcFor(type: number) {
    const loader = { load: (id: number) => TYPES[id] } as any;
    const world = new LiveWorld(loader, {} as any, {} as any, undefined, {} as any);
    world.applyTick({
        t: "tick",
        k: 1,
        ms: 400,
        n: [{ i: 7, f: 1, t: type, x: 3200, z: 3200, l: 0 }],
    });
    return world.npcs.get(7)!;
}

test("an npc that depends on a variable is shown as the npc it swaps in", () => {
    const npc = npcFor(1);
    expect(npc.npcType.id).toBe(1);
    expect(npc.visibleType?.id).toBe(2);
    expect(npc.getName()).toBe("Dr Fenkenstrain");
    expect(npc.getCombatLevel()).toBe(-1);
});

test("a hidden npc has nothing to show", () => {
    expect(npcFor(3).visibleType).toBeUndefined();
});

test("any other npc is shown as itself", () => {
    expect(npcFor(4).visibleType?.id).toBe(4);
});
