# SPDX-License-Identifier: Apache-2.0
# Copyright (C) Landstrip Contributors

NODE ?= node
ASSETS ?= $(CURDIR)/.git/releases/$(VERSION)
export ASSETS VERSION

.PHONY: publish-check publish
publish-check publish:
	"$(NODE)" scripts/publish.mjs $@
