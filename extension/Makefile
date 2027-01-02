# kyber, built with PGXS: make PG_CONFIG=/path/to/pg_config && make install PG_CONFIG=…
MODULE_big = kyber
OBJS = src/kyber.o src/observer.o src/decoder.o src/worker.o src/delivery.o src/delta.o src/core_bridge.o src/ivm.o src/tick.o src/sweep.o src/coalesce.o src/track.o src/maintain.o src/rows.o src/references.o src/guard.o
EXTENSION = kyber
DATA = sql/kyber--0.1.0.sql sql/kyber--0.1.1.sql sql/kyber--0.1.2.sql sql/kyber--0.2.0.sql sql/kyber--0.3.0.sql sql/kyber--0.4.0.sql \
       sql/kyber--0.1.0--0.1.1.sql sql/kyber--0.1.1--0.1.2.sql sql/kyber--0.1.2--0.2.0.sql sql/kyber--0.2.0--0.3.0.sql sql/kyber--0.3.0--0.4.0.sql
PG_CPPFLAGS = -Isrc
REGRESS = install capture decode decode_error
REGRESS_OPTS = --inputdir=test --outputdir=test --load-extension=kyber
EXTRA_CLEAN = test/results/noted test/results/turns

PG_CONFIG ?= pg_config
PGXS := $(shell $(PG_CONFIG) --pgxs)
include $(PGXS)

src/decoder.o src/decoder.bc: src/keys.h src/packed.h src/dictionary.h src/stabbing.h
src/observer.o src/observer.bc: src/packed.h src/keypile.h
src/worker.o src/worker.bc: src/noted.h src/turns.h

# The rule for what a probe notes (src/noted.h) against every set of maps a query can hold: a program of its own, which needs Postgres's headers and no server. Optimized whatever Postgres was built with, for gcc otherwise keeps functions of the headers that only a server links.
check-noted:
	@mkdir -p test/results
	$(CC) $(CFLAGS) -O1 $(CPPFLAGS) test/noted.c -o test/results/noted
	test/results/noted

# The rule for which kind of waiting query a batch begins with (src/turns.h) against all that a few others can do to keep one waiting: a program of its own, as check-noted's is.
check-turns:
	@mkdir -p test/results
	$(CC) $(CFLAGS) -O1 $(CPPFLAGS) test/turns.c -o test/results/turns
	test/results/turns
.PHONY: check-noted check-turns

# The PGXN release, kyber-<version>.zip: META.json and the sources of the commit checked out, without the crash hunt, which needs a Postgres built for it.
EXTVERSION = $(shell sed -n "s/^default_version = '\(.*\)'/\1/p" kyber.control)
dist:
	git archive --format zip --prefix=$(EXTENSION)-$(EXTVERSION)/ -o $(EXTENSION)-$(EXTVERSION).zip HEAD -- . ':!test/hunt'
.PHONY: dist
