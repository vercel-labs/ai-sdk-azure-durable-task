# Measured history scaling

Real DTS JS 0.4 executors, protobuf serializeBinary byte counts, scripted AI SDK 6 model. Node v22.15.0.
Full 2x2 matrix: inline/SQLite pointer history x rollover off/on. Every four-way comparison asserts identical complete transcripts (SHA-256).
Scenarios: independent conversation turns, one multi-step tool loop, and one long-lived queued session.
Rollover-on uses 10 model steps / 10 session turns per generation; independent terminal runs do not roll over.
Total wire bytes include retained old generations. SQLite bytes include the database and any WAL/SHM files after close/checkpoint.
Pointer state bounds DTS payload size; immutable external snapshots still consume growing storage. Wall time is not hosted DTS or LLM latency.

| Scenario | Count | Mode | Total history B | Peak generation B | External SQLite B | First/last model input B | Generations | ms |
|---|---:|---|---:|---:|---:|---|---:|---:|
| turns | 3 | inline/rollover-off | 87614 | 38036 | 0 | 1242/3450 | 3 | 85.6 |
| turns | 3 | inline/rollover-on | 87608 | 38034 | 0 | 1242/3450 | 3 | 17.07 |
| turns | 3 | sqlite/rollover-off | 24846 | 8365 | 49152 | 908/990 | 3 | 25.57 |
| turns | 3 | sqlite/rollover-on | 24840 | 8363 | 49152 | 908/990 | 3 | 30.58 |
| turns | 6 | inline/rollover-off | 254718 | 64536 | 0 | 1242/6762 | 6 | 38.13 |
| turns | 6 | inline/rollover-on | 254711 | 64534 | 0 | 1242/6762 | 6 | 45.12 |
| turns | 6 | sqlite/rollover-off | 49947 | 8366 | 90112 | 908/990 | 6 | 80.7 |
| turns | 6 | sqlite/rollover-on | 49935 | 8364 | 90112 | 908/990 | 6 | 55.83 |
| turns | 10 | inline/rollover-off | 601224 | 99883 | 0 | 1242/11178 | 10 | 53.01 |
| turns | 10 | inline/rollover-on | 601204 | 99881 | 0 | 1242/11178 | 10 | 72.35 |
| turns | 10 | sqlite/rollover-off | 83436 | 8373 | 180224 | 908/990 | 10 | 101.94 |
| turns | 10 | sqlite/rollover-on | 83416 | 8371 | 180224 | 908/990 | 10 | 106.49 |
| turns | 50 | inline/rollover-off | 11852703 | 453825 | 0 | 1242/55419 | 50 | 473.89 |
| turns | 50 | inline/rollover-on | 11852627 | 453823 | 0 | 1242/55419 | 50 | 437.41 |
| turns | 50 | sqlite/rollover-off | 418569 | 8379 | 3039232 | 908/991 | 50 | 486.15 |
| turns | 50 | sqlite/rollover-on | 418494 | 8377 | 3039232 | 908/991 | 50 | 576.03 |
| turns | 100 | inline/rollover-off | 45825359 | 896244 | 0 | 1242/110719 | 100 | 1546.89 |
| turns | 100 | inline/rollover-on | 45825179 | 896242 | 0 | 1242/110719 | 100 | 1377.37 |
| turns | 100 | sqlite/rollover-off | 837718 | 8386 | 11595776 | 908/991 | 100 | 1230.41 |
| turns | 100 | sqlite/rollover-on | 837512 | 8383 | 11595776 | 908/991 | 100 | 1195.12 |
| steps | 3 | inline/rollover-off | 156826 | 156826 | 0 | 1242/12180 | 1 | 26.23 |
| steps | 3 | inline/rollover-on | 156824 | 156824 | 0 | 1242/12180 | 1 | 24.18 |
| steps | 3 | sqlite/rollover-off | 21451 | 21451 | 77824 | 908/1242 | 1 | 28.77 |
| steps | 3 | sqlite/rollover-on | 21450 | 21450 | 77824 | 908/1242 | 1 | 23.17 |
| steps | 6 | inline/rollover-off | 475249 | 475249 | 0 | 1242/23098 | 1 | 48.45 |
| steps | 6 | inline/rollover-on | 475247 | 475247 | 0 | 1242/23098 | 1 | 42.72 |
| steps | 6 | sqlite/rollover-off | 40795 | 40795 | 196608 | 908/1555 | 1 | 46.72 |
| steps | 6 | sqlite/rollover-on | 40793 | 40793 | 196608 | 908/1555 | 1 | 50 |
| steps | 10 | inline/rollover-off | 1165039 | 1165039 | 0 | 1242/37357 | 1 | 99.6 |
| steps | 10 | inline/rollover-on | 1202513 | 1008420 | 0 | 1242/37357 | 2 | 111.78 |
| steps | 10 | sqlite/rollover-off | 69164 | 69164 | 454656 | 908/1674 | 1 | 99.27 |
| steps | 10 | sqlite/rollover-on | 70951 | 64213 | 454656 | 908/1674 | 2 | 84.94 |
| steps | 50 | inline/rollover-off | 24678728 | 24678728 | 0 | 1242/179726 | 1 | 4165.02 |
| steps | 50 | inline/rollover-on | 25221973 | 8707893 | 0 | 1242/179726 | 6 | 1969.57 |
| steps | 50 | sqlite/rollover-off | 354752 | 354752 | 9310208 | 908/1683 | 1 | 1054.53 |
| steps | 50 | sqlite/rollover-on | 363663 | 73181 | 9310208 | 908/1683 | 6 | 646.48 |
| steps | 100 | inline/rollover-off | 96569422 | 96569422 | 0 | 1242/357690 | 1 | 29211.79 |
| steps | 100 | inline/rollover-on | 98545520 | 18329893 | 0 | 1242/357691 | 11 | 6787.51 |
| steps | 100 | sqlite/rollover-off | 714557 | 714557 | 36397056 | 908/1697 | 1 | 3640.73 |
| steps | 100 | sqlite/rollover-on | 732237 | 73732 | 36401152 | 908/1698 | 11 | 1907.13 |
| session | 3 | inline/rollover-off | 129002 | 129002 | 0 | 1337/11190 | 1 | 11.98 |
| session | 3 | inline/rollover-on | 129000 | 129000 | 0 | 1337/11190 | 1 | 22.36 |
| session | 3 | sqlite/rollover-off | 32054 | 32054 | 65536 | 1003/3263 | 1 | 30.69 |
| session | 3 | sqlite/rollover-on | 32052 | 32052 | 65536 | 1003/3263 | 1 | 24.14 |
| session | 6 | inline/rollover-off | 459563 | 459563 | 0 | 1337/24843 | 1 | 60.03 |
| session | 6 | inline/rollover-on | 459561 | 459561 | 0 | 1337/24843 | 1 | 49.3 |
| session | 6 | sqlite/rollover-off | 83300 | 83300 | 176128 | 1003/5402 | 1 | 56.86 |
| session | 6 | sqlite/rollover-on | 83298 | 83298 | 176128 | 1003/5402 | 1 | 58.16 |
| session | 10 | inline/rollover-off | 1194558 | 1194558 | 0 | 1337/40515 | 1 | 137.99 |
| session | 10 | inline/rollover-on | 1194556 | 1194556 | 0 | 1337/40515 | 1 | 153.51 |
| session | 10 | sqlite/rollover-off | 161734 | 161734 | 434176 | 1003/5722 | 1 | 129.78 |
| session | 10 | sqlite/rollover-on | 161732 | 161732 | 434176 | 1003/5722 | 1 | 137.79 |
| session | 50 | inline/rollover-off | 26601628 | 26601628 | 0 | 1337/196091 | 1 | 6392.1 |
| session | 50 | inline/rollover-on | 27062647 | 9732017 | 0 | 1337/196091 | 5 | 2178.96 |
| session | 50 | sqlite/rollover-off | 1117965 | 1117965 | 9752576 | 1003/7539 | 1 | 3970.82 |
| session | 50 | sqlite/rollover-on | 1195535 | 265385 | 9752576 | 1003/7539 | 5 | 1212.69 |
| session | 100 | inline/rollover-off | 104169997 | 104169997 | 0 | 1337/388292 | 1 | 36441.7 |
| session | 100 | inline/rollover-on | 106191866 | 20279467 | 0 | 1337/388292 | 10 | 7772.43 |
| session | 100 | sqlite/rollover-off | 2389273 | 2389273 | 38715392 | 1003/7540 | 1 | 22660.07 |
| session | 100 | sqlite/rollover-on | 2683481 | 291236 | 38715392 | 1003/7540 | 10 | 2971.71 |
