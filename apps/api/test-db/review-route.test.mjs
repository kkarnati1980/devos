// DEVOS-286 M3.4-b (docs/modules/M3.4.md, pass rule): the AT8 route test also runs in the api-db job, as the pass rule
// says. It needs no database; importing it registers its tests with this run.
import "../test/review-verdicts.test.mjs";
