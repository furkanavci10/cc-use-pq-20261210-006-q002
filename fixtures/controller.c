#define _GNU_SOURCE
#include <errno.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>

enum { CAPACITY = 8, BOOT = 17 };
enum { PRESENT = 1, PLUG = 2, ENABLED = 4, ENERGIZED = 8, SELF_TEST = 16 };
enum { IDLE = PRESENT | ENABLED | SELF_TEST };

struct header {
    char magic[4];
    uint16_t abi;
    uint16_t stride;
    uint32_t capacity;
    uint32_t boot;
    uint32_t cursor;
    uint32_t capture_tick;
    uint32_t begin;
    uint32_t end;
    uint32_t checksum;
    uint32_t reserved;
};

struct slot {
    uint32_t begin;
    uint32_t sequence;
    uint32_t tick;
    uint16_t port;
    uint16_t bits;
    uint16_t fault;
    uint16_t available_amps;
    uint32_t session;
    int32_t meter_watts;
    uint32_t reserved;
    uint32_t checksum;
    uint32_t end;
};

struct recorder {
    struct header head;
    struct slot slots[CAPACITY];
};

_Static_assert(sizeof(struct header) == 40, "header layout");
_Static_assert(sizeof(struct slot) == 40, "slot layout");
_Static_assert(offsetof(struct slot, checksum) == 32, "slot CRC");
_Static_assert(offsetof(struct slot, end) == 36, "slot commit marker");

static uint32_t checksum(const void *data, size_t bytes) {
    uint32_t crc = UINT32_C(0xffffffff);
    const unsigned char *p = data;
    for (size_t i = 0; i < bytes; ++i) {
        crc ^= p[i];
        for (unsigned bit = 0; bit < 8; ++bit) {
            uint32_t mask = (uint32_t)-(int32_t)(crc & 1u);
            crc = (crc >> 1) ^ (UINT32_C(0xedb88320) & mask);
        }
    }
    return ~crc;
}

static void observe(struct recorder *rec, uint32_t tick, uint16_t port, uint16_t bits,
                    uint16_t fault, uint16_t amps, uint32_t session, int32_t watts) {
    uint32_t seq = ++rec->head.cursor;
    struct slot *row = &rec->slots[(seq - 1) % CAPACITY];
    row->begin = 2 * seq - 1;
    row->sequence = seq;
    row->tick = tick;
    row->port = port;
    row->bits = bits;
    row->fault = fault;
    row->available_amps = amps;
    row->session = session;
    row->meter_watts = watts;
    row->reserved = 0;
    row->checksum = checksum(&row->sequence, 28);
    row->end = 2 * seq;
    row->begin = row->end;
}

static void idle(struct recorder *rec, uint32_t tick, uint16_t port) {
    observe(rec, tick, port, IDLE, 0, port == 1 ? 80 : 32, 0, 0);
}


/* The mixed rehearsal keeps one boot and switches collection format per port.
   ABI 2 reuses the former reserved word for a per-slot layout tag and an
   upgrade phase tag.  Tag zero is structurally valid and deliberately leaves
   the record without a proven layout. */
enum { LAYOUT_LEGACY = 1, LAYOUT_EXTENDED = 2, PHASE_TRANSITION = 1 };

static void fill(struct slot *rows, uint32_t seq, uint32_t tick, uint16_t port,
                 uint16_t bits, uint16_t fault, uint16_t amps, uint32_t session,
                 int32_t watts, uint16_t layout, uint16_t phase) {
    struct slot *row = &rows[seq - 1];
    row->begin = 2 * seq;
    row->sequence = seq;
    row->tick = tick;
    row->port = port;
    row->bits = bits;
    row->fault = fault;
    row->available_amps = amps;
    row->session = session;
    row->meter_watts = watts;
    row->reserved = ((uint32_t)phase << 16) | layout;
    row->checksum = checksum(&row->sequence, 28);
    row->end = 2 * seq;
}

static int mixed_snapshot(uint16_t abi, const struct slot *rows, uint32_t cursor,
                          uint32_t tick, const char *path) {
    struct recorder rec;
    memset(&rec, 0, sizeof rec);
    memcpy(rec.head.magic, "BAYR", 4);
    rec.head.abi = abi;
    rec.head.stride = sizeof(struct slot);
    rec.head.capacity = CAPACITY;
    rec.head.boot = BOOT;
    rec.head.cursor = cursor;
    rec.head.capture_tick = tick;
    rec.head.begin = rec.head.end = cursor * 2;
    rec.head.checksum = checksum(&rec.head, 32);
    uint32_t first = cursor > CAPACITY ? cursor - CAPACITY + 1 : 1;
    for (uint32_t seq = first; seq <= cursor; ++seq) {
        rec.slots[(seq - 1) % CAPACITY] = rows[seq - 1];
    }
    FILE *file = fopen(path, "wb");
    if (file == NULL) {
        fprintf(stderr, "open %s: %s\n", path, strerror(errno));
        return 0;
    }
    int complete = fwrite(&rec, sizeof rec, 1, file) == 1;
    return fclose(file) == 0 && complete;
}

static int mixed(const char *early, const char *mid, const char *late) {
    struct slot rows[16];
    memset(rows, 0, sizeof rows);
    fill(rows, 1, 10, 1, IDLE, 0, 80, 0, 0, 0, 0);
    fill(rows, 2, 12, 2, IDLE, 0, 32, 0, 0, 0, 0);
    fill(rows, 3, 20, 1, IDLE, 0, 80, 0, 0, 0, 0);
    fill(rows, 4, 22, 2, IDLE, 0, 32, 0, 0, 0, 0);
    fill(rows, 5, 30, 1, IDLE, 0, 80, 0, 0, 0, 0);
    fill(rows, 6, 32, 2, IDLE, 0, 32, 0, 0, 0, 0);
    fill(rows, 7, 35, 1, IDLE, 0, 80, 0, 0, LAYOUT_EXTENDED, PHASE_TRANSITION);
    fill(rows, 8, 42, 2, IDLE, 0, 32, 0, 0, LAYOUT_LEGACY, 0);
    fill(rows, 9, 45, 1, IDLE, 0, 80, 0, 0, 0, 0);
    fill(rows, 10, 52, 2, IDLE, 0, 32, 0, 0, 0, 0);
    fill(rows, 11, 55, 1, IDLE, 0, 80, 0, 0, LAYOUT_EXTENDED, 0);
    fill(rows, 12, 62, 2, IDLE, 0, 32, 0, 0, LAYOUT_LEGACY, 0);
    fill(rows, 13, 65, 1, IDLE, 0, 80, 0, 0, LAYOUT_EXTENDED, 0);
    fill(rows, 14, 72, 2, IDLE, 0, 32, 0, 0, LAYOUT_LEGACY, 0);
    fill(rows, 15, 75, 1, IDLE, 0, 80, 0, 0, LAYOUT_EXTENDED, 0);
    fill(rows, 16, 82, 2, IDLE, 0, 32, 0, 0, LAYOUT_LEGACY, 0);
    if (!mixed_snapshot(1, rows, 6, 40, early)) {
        return 4;
    }
    if (!mixed_snapshot(2, rows, 10, 55, mid)) {
        return 5;
    }
    return mixed_snapshot(2, rows, 16, 100, late) ? 0 : 6;
}

static int snapshot(struct recorder *rec, const char *path, uint32_t tick) {
    rec->head.capture_tick = tick;
    rec->head.begin = rec->head.end = rec->head.cursor * 2;
    rec->head.checksum = checksum(&rec->head, 32);
    FILE *file = fopen(path, "wb");
    if (file == NULL) {
        fprintf(stderr, "open %s: %s\n", path, strerror(errno));
        return 0;
    }
    int complete = fwrite(rec, sizeof *rec, 1, file) == 1;
    return fclose(file) == 0 && complete;
}

int main(int argc, char **argv) {
    if (argc != 5) {
        return 2;
    }
    int nominal = strcmp(argv[1], "nominal") == 0;
    int torn = strcmp(argv[1], "torn") == 0;
    int repaired = strcmp(argv[1], "repaired") == 0;
    int mixedMode = strcmp(argv[1], "mixed") == 0;
    if (!nominal && !torn && !repaired && !mixedMode && strcmp(argv[1], "fault") != 0) {
        return 2;
    }
    if (mixedMode) {
        return mixed(argv[2], argv[3], argv[4]);
    }
    struct recorder *rec = mmap(NULL, sizeof *rec, PROT_READ | PROT_WRITE,
                                MAP_SHARED | MAP_ANONYMOUS, -1, 0);
    if (rec == MAP_FAILED) {
        return 3;
    }
    memcpy(rec->head.magic, "BAYR", 4);
    rec->head.abi = 1;
    rec->head.stride = sizeof(struct slot);
    rec->head.capacity = CAPACITY;
    rec->head.boot = BOOT;
    idle(rec, 10, 1);
    idle(rec, 12, 2);
    idle(rec, 20, 1);
    idle(rec, 22, 2);
    if (nominal) {
        idle(rec, 30, 1);
    } else {
        observe(rec, 30, 1, IDLE, 44, 0, 0, 0);
    }
    observe(rec, 35, 2, IDLE | PLUG | ENERGIZED, 0, 32, 39, 5000);
    uint32_t mark = rec->slots[4].begin;
    if (torn || repaired) {
        rec->slots[4].begin = mark - 1;
    }
    if (!snapshot(rec, argv[2], 40)) {
        return 4;
    }
    rec->slots[4].begin = mark;
    if (repaired && !snapshot(rec, argv[3], 41)) {
        return 5;
    }
    idle(rec, 50, 1);
    idle(rec, 60, 1);
    idle(rec, 61, 2);
    idle(rec, 71, 2);
    idle(rec, 72, 1);
    idle(rec, 75, 2);
    idle(rec, 81, 1);
    idle(rec, 86, 2);
    if (!snapshot(rec, argv[4], 100)) {
        return 6;
    }
    return munmap(rec, sizeof *rec) == 0 ? 0 : 7;
}
