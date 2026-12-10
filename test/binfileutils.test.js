import assert from "assert";
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";

import * as binFileUtils from "../src/binfileutils.js";

const require = createRequire(import.meta.url);

// The order of the scalar field of bn128, a number of 32 bytes
const r = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;

// Bytes that depend on their position, to see that they are read from the right place
function pattern(length, seed) {
    const buff = new Uint8Array(length);
    for (let i=0; i<length; i++) buff[i] = (i*7 + (i >> 8)*13 + seed) & 0xFF;
    return buff;
}

function le32(n) {
    const buff = new Uint8Array(4);
    new DataView(buff.buffer).setUint32(0, n, true);
    return buff;
}

function le64(n) {
    const buff = new Uint8Array(8);
    new DataView(buff.buffer).setBigUint64(0, BigInt(n), true);
    return buff;
}

function concat(...buffs) {
    return new Uint8Array(Buffer.concat(buffs));
}

// A file of type "test" and version 1 with the sections given as [id, content]
async function writeBinFile(fileName, sections, utils) {
    utils = utils || binFileUtils;
    const fd = await utils.createBinFile(fileName, "test", 1, sections.length);
    for (const [id, content] of sections) {
        await utils.startWriteSection(fd, id);
        await fd.write(content);
        await utils.endWriteSection(fd);
    }
    await fd.close();
}

describe("binfileutils", function () {
    this.timeout(30000);

    let dir;
    let nFiles = 0;

    // The name of a file that does not exist yet
    function newFileName() {
        return path.join(dir, "file" + (nFiles++) + ".bin");
    }

    before(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "binfileutils-"));
    });

    after(() => {
        // fastfile releases the descriptor of a file after its close has finished, and
        // Windows does not remove a file that is open, so the removal is tried again
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    });

    describe("createBinFile", () => {
        it("should write the type, the version and the number of sections", async () => {
            const fileName = newFileName();

            const fd = await binFileUtils.createBinFile(fileName, "test", 3, 2);
            assert.equal(fd.pos, 12);
            await fd.close();

            assert.deepEqual(
                new Uint8Array(fs.readFileSync(fileName)),
                concat(Buffer.from("test"), le32(3), le32(2))
            );
        });

        it("should replace a file that exists", async () => {
            const fileName = newFileName();
            fs.writeFileSync(fileName, pattern(1000, 1));

            const fd = await binFileUtils.createBinFile(fileName, "test", 1, 0);
            await fd.close();

            assert.equal(fs.statSync(fileName).size, 12);
        });

        it("should give the size of the cache and of the pages to fastfile", async () => {
            const fd = await binFileUtils.createBinFile(newFileName(), "test", 1, 0, 1 << 20, 1 << 18);

            // fastfile takes a page of the size that it is given, or bigger if the blocks
            // of the file system are bigger
            assert.ok(fd.pageSize >= (1 << 18));
            assert.equal(fd.maxPagesLoaded, Math.floor((1 << 20) / fd.pageSize) + 1);

            await fd.close();
        });
    });

    describe("startWriteSection and endWriteSection", () => {
        it("should write the id and the size before the content of each section", async () => {
            const fileName = newFileName();
            const content = pattern(5, 1);

            await writeBinFile(fileName, [[7, content], [2, new Uint8Array(0)]]);

            assert.deepEqual(
                new Uint8Array(fs.readFileSync(fileName)),
                concat(
                    Buffer.from("test"), le32(1), le32(2),
                    le32(7), le64(5), content,
                    le32(2), le64(0)
                )
            );
        });

        it("should leave the position at the end of the section", async () => {
            const fd = await binFileUtils.createBinFile(newFileName(), "test", 1, 1);

            await binFileUtils.startWriteSection(fd, 1);
            assert.equal(fd.pos, 12 + 12);
            await fd.write(pattern(100, 1));
            await binFileUtils.endWriteSection(fd);
            assert.equal(fd.pos, 12 + 12 + 100);

            await fd.close();
        });

        it("should not start a section when another one is being written", async () => {
            const fd = await binFileUtils.createBinFile(newFileName(), "test", 1, 2);

            await binFileUtils.startWriteSection(fd, 1);
            await assert.rejects(binFileUtils.startWriteSection(fd, 2), /Already writing a section/);
            await binFileUtils.endWriteSection(fd);

            await fd.close();
        });

        it("should not end a section when none is being written", async () => {
            const fd = await binFileUtils.createBinFile(newFileName(), "test", 1, 1);

            await assert.rejects(binFileUtils.endWriteSection(fd), /Not writing a section/);

            await fd.close();
        });
    });

    describe("readBinFile", () => {
        it("should return the position and the size of each section", async () => {
            const fileName = newFileName();
            await writeBinFile(fileName, [[4, pattern(10, 1)], [1, pattern(300, 2)], [6, new Uint8Array(0)]]);

            const {fd, sections} = await binFileUtils.readBinFile(fileName, "test", 1);

            // The sections are indexed by their id, and each id has a list
            assert.deepEqual(sections[4], [{p: 24, size: 10}]);
            assert.deepEqual(sections[1], [{p: 46, size: 300}]);
            assert.deepEqual(sections[6], [{p: 358, size: 0}]);
            assert.equal(typeof sections[2], "undefined");
            assert.equal(typeof sections[5], "undefined");

            await fd.close();
        });

        it("should return the sections that have the same id in the order of the file", async () => {
            const fileName = newFileName();
            await writeBinFile(fileName, [[5, pattern(10, 1)], [3, pattern(20, 2)], [5, pattern(30, 3)]]);

            const {fd, sections} = await binFileUtils.readBinFile(fileName, "test", 1);

            assert.deepEqual(sections[5], [{p: 24, size: 10}, {p: 78, size: 30}]);
            assert.deepEqual(sections[3], [{p: 46, size: 20}]);

            await fd.close();
        });

        it("should read a file that has no sections", async () => {
            const fileName = newFileName();
            await writeBinFile(fileName, []);

            const {fd, sections} = await binFileUtils.readBinFile(fileName, "test", 1);

            assert.deepEqual(sections, []);

            await fd.close();
        });

        it("should accept the versions up to maxVersion", async () => {
            const fileName = newFileName();
            const fdW = await binFileUtils.createBinFile(fileName, "test", 2, 0);
            await fdW.close();

            const {fd} = await binFileUtils.readBinFile(fileName, "test", 2);
            await fd.close();
        });

        it("should reject a file of another type", async () => {
            const fileName = newFileName();
            await writeBinFile(fileName, [[1, pattern(10, 1)]]);

            await assert.rejects(binFileUtils.readBinFile(fileName, "zkey", 1), (err) => {
                assert.match(err.message, /Invalid File format/);
                // The error says which file it is
                assert.ok(err.message.includes(fileName));
                return true;
            });
        });

        it("should reject a version over maxVersion", async () => {
            const fileName = newFileName();
            const fd = await binFileUtils.createBinFile(fileName, "test", 2, 0);
            await fd.close();

            await assert.rejects(binFileUtils.readBinFile(fileName, "test", 1), /Version not supported/);
        });

        it("should close the file that it rejects", async () => {
            const fileName = newFileName();
            await writeBinFile(fileName, [[1, pattern(10, 1)]]);
            const cutFileName = newFileName();
            fs.writeFileSync(cutFileName, fs.readFileSync(fileName).subarray(0, 30));

            // The files that are opened while readBinFile runs
            const handles = [];
            const open = fs.promises.open;
            fs.promises.open = async function (...args) {
                const handle = await open.apply(this, args);
                handles.push(handle);
                return handle;
            };

            try {
                await assert.rejects(binFileUtils.readBinFile(fileName, "zkey", 1), /Invalid File format/);
                await assert.rejects(binFileUtils.readBinFile(fileName, "test", 0), /Version not supported/);
                await assert.rejects(binFileUtils.readBinFile(cutFileName, "test", 1), /The file is not complete/);
            } finally {
                fs.promises.open = open;
            }

            assert.equal(handles.length, 3);
            // The descriptor of a file that is closed is -1
            for (const handle of handles) assert.equal(handle.fd, -1);
        });

        describe("a file that is not complete", () => {
            // The header and two sections of 10 and 20 bytes: 12 + (12 + 10) + (12 + 20) bytes
            let bytes;

            before(async () => {
                const fileName = newFileName();
                await writeBinFile(fileName, [[4, pattern(10, 1)], [1, pattern(20, 2)]]);
                bytes = new Uint8Array(fs.readFileSync(fileName));
                assert.equal(bytes.length, 66);
            });

            it("should reject a file of the file system that is cut at any point", async () => {
                for (let size=0; size<bytes.length; size++) {
                    const fileName = newFileName();
                    fs.writeFileSync(fileName, bytes.slice(0, size));

                    await assert.rejects(binFileUtils.readBinFile(fileName, "test", 1), (err) => {
                        assert.match(err.message, /The file is not complete/, "cut at " + size);
                        // The error says which file it is
                        assert.ok(err.message.includes(fileName));
                        return true;
                    });
                }
            });

            it("should reject a file in memory that is cut at any point", async () => {
                for (let size=0; size<bytes.length; size++) {
                    await assert.rejects(
                        binFileUtils.readBinFile(bytes.slice(0, size), "test", 1),
                        /The file is not complete/,
                        "cut at " + size
                    );
                }
            });

            it("should reject a file whose last section says a size that it does not have", async () => {
                // The size of the last section, at 12 + (12 + 10) + 4, says one byte more
                const longer = bytes.slice();
                longer[38] += 1;

                await assert.rejects(binFileUtils.readBinFile(longer, "test", 1), /The file is not complete/);
            });

            it("should accept the file when it is complete", async () => {
                const {fd, sections} = await binFileUtils.readBinFile(bytes, "test", 1);

                assert.deepEqual(sections[4], [{p: 24, size: 10}]);
                assert.deepEqual(sections[1], [{p: 46, size: 20}]);

                await fd.close();
            });
        });

        it("should give the size of the cache and of the pages to fastfile", async () => {
            const fileName = newFileName();
            await writeBinFile(fileName, [[1, pattern(10, 1)]]);

            const {fd} = await binFileUtils.readBinFile(fileName, "test", 1, 1 << 20, 1 << 18);

            assert.ok(fd.pageSize >= (1 << 18));
            assert.equal(fd.maxPagesLoaded, Math.floor((1 << 20) / fd.pageSize) + 1);

            await fd.close();
        });
    });

    describe("startReadUniqueSection and endReadSection", () => {
        let fileName;

        before(async () => {
            fileName = newFileName();
            await writeBinFile(fileName, [[5, pattern(10, 1)], [3, pattern(20, 2)], [5, pattern(30, 3)]]);
        });

        it("should set the position at the start of the section", async () => {
            const {fd, sections} = await binFileUtils.readBinFile(fileName, "test", 1);

            await binFileUtils.startReadUniqueSection(fd, sections, 3);
            assert.equal(fd.pos, sections[3][0].p);
            assert.deepEqual(await fd.read(20), pattern(20, 2));
            await binFileUtils.endReadSection(fd);

            // Another section can be read after the end of the first one
            await binFileUtils.startReadUniqueSection(fd, sections, 3);
            await fd.read(20);
            await binFileUtils.endReadSection(fd);

            await fd.close();
        });

        it("should check that the section was read to its end", async () => {
            const {fd, sections} = await binFileUtils.readBinFile(fileName, "test", 1);

            await binFileUtils.startReadUniqueSection(fd, sections, 3);
            await fd.read(8);
            await assert.rejects(binFileUtils.endReadSection(fd), /Invalid section size reading/);

            // With noCheck the section can be left before its end
            await binFileUtils.endReadSection(fd, true);

            await fd.close();
        });

        it("should not start a section that the file does not have", async () => {
            const {fd, sections} = await binFileUtils.readBinFile(fileName, "test", 1);

            await assert.rejects(binFileUtils.startReadUniqueSection(fd, sections, 9), /Missing section 9/);

            await fd.close();
        });

        it("should not start a section that the file has more than once", async () => {
            const {fd, sections} = await binFileUtils.readBinFile(fileName, "test", 1);

            await assert.rejects(binFileUtils.startReadUniqueSection(fd, sections, 5), /Section Duplicated 5/);

            await fd.close();
        });

        it("should not start a section when another one is being read", async () => {
            const {fd, sections} = await binFileUtils.readBinFile(fileName, "test", 1);

            await binFileUtils.startReadUniqueSection(fd, sections, 3);
            await assert.rejects(binFileUtils.startReadUniqueSection(fd, sections, 3), /Already reading a section/);

            await fd.close();
        });

        it("should not end a section when none is being read", async () => {
            const {fd} = await binFileUtils.readBinFile(fileName, "test", 1);

            await assert.rejects(binFileUtils.endReadSection(fd), /Not reading a section/);

            await fd.close();
        });
    });

    describe("writeBigInt and readBigInt", () => {
        const values = [0n, 1n, 255n, 256n, (1n << 64n) - 1n, r, (1n << 256n) - 1n];

        it("should read the numbers that were written", async () => {
            const fileName = newFileName();

            const fdW = await binFileUtils.createBinFile(fileName, "test", 1, 1);
            await binFileUtils.startWriteSection(fdW, 1);
            for (const v of values) await binFileUtils.writeBigInt(fdW, v, 32);
            await binFileUtils.endWriteSection(fdW);
            await fdW.close();

            const {fd, sections} = await binFileUtils.readBinFile(fileName, "test", 1);
            assert.equal(sections[1][0].size, values.length*32);

            await binFileUtils.startReadUniqueSection(fd, sections, 1);
            for (const v of values) {
                const res = await binFileUtils.readBigInt(fd, 32);
                assert.equal(typeof res, "bigint");
                assert.equal(res, v);
            }
            await binFileUtils.endReadSection(fd);

            await fd.close();
        });

        it("should write the numbers in little endian with the size that is given", async () => {
            const fileName = newFileName();

            const fdW = await binFileUtils.createBinFile(fileName, "test", 1, 0);
            await binFileUtils.writeBigInt(fdW, 0x0102030405n, 8);
            await fdW.close();

            assert.deepEqual(
                new Uint8Array(fs.readFileSync(fileName)).slice(12),
                new Uint8Array([5, 4, 3, 2, 1, 0, 0, 0])
            );
        });

        it("should write and read at the position that is given", async () => {
            const fileName = newFileName();

            const fdW = await binFileUtils.createBinFile(fileName, "test", 1, 0);
            await fdW.write(new Uint8Array(64));
            await binFileUtils.writeBigInt(fdW, r, 32, 12 + 16);
            await fdW.close();

            const {fd} = await binFileUtils.readBinFile(fileName, "test", 1);
            assert.equal(await binFileUtils.readBigInt(fd, 32, 12 + 16), r);
            assert.equal(await binFileUtils.readBigInt(fd, 16, 12), 0n);
            await fd.close();
        });
    });

    describe("readSection", () => {
        const content = pattern(1000, 5);
        let fileName;

        before(async () => {
            fileName = newFileName();
            await writeBinFile(fileName, [[1, pattern(10, 1)], [2, content], [3, new Uint8Array(0)]]);
        });

        it("should return the content of a section", async () => {
            const {fd, sections} = await binFileUtils.readBinFile(fileName, "test", 1);

            const res = await binFileUtils.readSection(fd, sections, 2);
            assert.ok(res instanceof Uint8Array);
            assert.deepEqual(res, content);

            // It is not a section that is being read: another one can be started
            await binFileUtils.startReadUniqueSection(fd, sections, 1);

            await fd.close();
        });

        it("should return a part of a section", async () => {
            const {fd, sections} = await binFileUtils.readBinFile(fileName, "test", 1);

            assert.deepEqual(await binFileUtils.readSection(fd, sections, 2, 100, 50), content.slice(100, 150));
            // Without a length, to the end of the section
            assert.deepEqual(await binFileUtils.readSection(fd, sections, 2, 900), content.slice(900));

            await fd.close();
        });

        it("should return an empty buffer for a section that is empty", async () => {
            const {fd, sections} = await binFileUtils.readBinFile(fileName, "test", 1);

            assert.deepEqual(await binFileUtils.readSection(fd, sections, 3), new Uint8Array(0));

            await fd.close();
        });

        it("should not read out of the section", async () => {
            const {fd, sections} = await binFileUtils.readBinFile(fileName, "test", 1);

            await assert.rejects(binFileUtils.readSection(fd, sections, 2, 900, 101), /Reading out of the range of the section/);
            await assert.rejects(binFileUtils.readSection(fd, sections, 2, 0, 1001), /Reading out of the range of the section/);

            await fd.close();
        });
    });

    describe("copySection", () => {
        // Bigger than a page in every file system, so it is copied in more than one chunk
        const content = pattern(300000, 9);
        let fileName;

        before(async () => {
            fileName = newFileName();
            await writeBinFile(fileName, [[1, pattern(10, 1)], [2, content]]);
        });

        it("should copy a section to another file", async () => {
            const fileNameTo = newFileName();

            const {fd: fdFrom, sections} = await binFileUtils.readBinFile(fileName, "test", 1);
            assert.ok(content.length > fdFrom.pageSize);
            const fdTo = await binFileUtils.createBinFile(fileNameTo, "test", 1, 2);
            await binFileUtils.copySection(fdFrom, sections, fdTo, 2);
            await binFileUtils.copySection(fdFrom, sections, fdTo, 1);
            await fdTo.close();
            await fdFrom.close();

            const {fd, sections: sectionsTo} = await binFileUtils.readBinFile(fileNameTo, "test", 1);
            assert.deepEqual(sectionsTo[2], [{p: 24, size: content.length}]);
            assert.deepEqual(sectionsTo[1], [{p: 24 + content.length + 12, size: 10}]);
            assert.ok(Buffer.from(content).equals(await binFileUtils.readSection(fd, sectionsTo, 2)));
            assert.deepEqual(await binFileUtils.readSection(fd, sectionsTo, 1), pattern(10, 1));
            await fd.close();
        });

        it("should copy only the first bytes when a size is given", async () => {
            const fileNameTo = newFileName();
            const size = 100000;

            const {fd: fdFrom, sections} = await binFileUtils.readBinFile(fileName, "test", 1);
            const fdTo = await binFileUtils.createBinFile(fileNameTo, "test", 1, 1);
            await binFileUtils.copySection(fdFrom, sections, fdTo, 2, size);
            await fdTo.close();
            await fdFrom.close();

            const {fd, sections: sectionsTo} = await binFileUtils.readBinFile(fileNameTo, "test", 1);
            assert.deepEqual(sectionsTo[2], [{p: 24, size: size}]);
            assert.ok(Buffer.from(content.slice(0, size)).equals(await binFileUtils.readSection(fd, sectionsTo, 2)));
            await fd.close();
        });
    });

    describe("sectionIsEqual", () => {
        // Bigger than the buffer of the comparison, which is 16 pages
        const content = pattern(300000, 9);
        let fileName;

        async function isEqualTo(otherContent) {
            const otherFileName = newFileName();
            await writeBinFile(otherFileName, [[2, otherContent]]);

            const {fd: fd1, sections: sections1} = await binFileUtils.readBinFile(fileName, "test", 1);
            const {fd: fd2, sections: sections2} = await binFileUtils.readBinFile(otherFileName, "test", 1);
            const res = await binFileUtils.sectionIsEqual(fd1, sections1, fd2, sections2, 2);
            await fd1.close();
            await fd2.close();

            return res;
        }

        before(async () => {
            fileName = newFileName();
            await writeBinFile(fileName, [[1, pattern(10, 1)], [2, content]]);
        });

        it("should be true for two sections with the same content", async () => {
            assert.equal(await isEqualTo(content), true);
        });

        it("should be false when a byte is different", async () => {
            const first = content.slice();
            first[0] ^= 1;
            assert.equal(await isEqualTo(first), false);

            const last = content.slice();
            last[last.length - 1] ^= 1;
            assert.equal(await isEqualTo(last), false);
        });

        it("should be false when the sizes are different", async () => {
            assert.equal(await isEqualTo(content.slice(0, content.length - 1)), false);
        });
    });

    describe("files in memory", () => {
        it("should write and read a file that is in memory", async () => {
            const mem = {type: "mem"};
            const content = pattern(1000, 3);

            const fdW = await binFileUtils.createBinFile(mem, "test", 1, 2);
            await binFileUtils.startWriteSection(fdW, 1);
            await binFileUtils.writeBigInt(fdW, r, 32);
            await binFileUtils.endWriteSection(fdW);
            await binFileUtils.startWriteSection(fdW, 2);
            await fdW.write(content);
            await binFileUtils.endWriteSection(fdW);
            await fdW.close();

            assert.equal(mem.data.length, 12 + 12 + 32 + 12 + 1000);

            // The object that was written, or its bytes
            for (const file of [mem, mem.data]) {
                const {fd, sections} = await binFileUtils.readBinFile(file, "test", 1);
                await binFileUtils.startReadUniqueSection(fd, sections, 1);
                assert.equal(await binFileUtils.readBigInt(fd, 32), r);
                await binFileUtils.endReadSection(fd);
                assert.deepEqual(await binFileUtils.readSection(fd, sections, 2), content);
                await fd.close();
            }
        });
    });

    describe("build/main.cjs", () => {
        const cjs = require("../build/main.cjs");

        it("should have the functions of the source", () => {
            assert.deepEqual(Object.keys(cjs).sort(), Object.keys(binFileUtils).sort());
            for (const name of Object.keys(binFileUtils)) {
                assert.equal(typeof cjs[name], "function", name);
            }
        });

        it("should write a file that the source reads, and read the one of the source", async () => {
            const content = pattern(1000, 3);

            const fileNameCjs = newFileName();
            await writeBinFile(fileNameCjs, [[1, content]], cjs);
            const {fd: fd1, sections: sections1} = await binFileUtils.readBinFile(fileNameCjs, "test", 1);
            assert.deepEqual(await binFileUtils.readSection(fd1, sections1, 1), content);
            await fd1.close();

            const fileNameSrc = newFileName();
            await writeBinFile(fileNameSrc, [[1, content]]);
            const {fd: fd2, sections: sections2} = await cjs.readBinFile(fileNameSrc, "test", 1);
            assert.deepEqual(new Uint8Array(await cjs.readSection(fd2, sections2, 1)), content);
            await fd2.close();
        });
    });
});
