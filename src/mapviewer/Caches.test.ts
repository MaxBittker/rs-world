import { deleteOldCaches } from "./Caches";

test("only older game caches are deleted", async () => {
    const remove = jest.fn().mockResolvedValue(true);
    Object.defineProperty(window, "caches", {
        configurable: true,
        value: {
            keys: jest
                .fn()
                .mockResolvedValue([
                    "rs-sdk-289",
                    "rs-sdk-289-aaaa",
                    "rs-sdk-289-bbbb",
                    "map-images",
                ]),
            delete: remove,
        },
    });

    await deleteOldCaches("rs-sdk-289-bbbb");

    expect(remove.mock.calls.map(([name]) => name)).toEqual(["rs-sdk-289", "rs-sdk-289-aaaa"]);
});
