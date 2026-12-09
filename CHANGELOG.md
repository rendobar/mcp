# Changelog

## [2.0.0](https://github.com/rendobar/mcp/compare/v1.13.2...v2.0.0) (2026-12-09)


### ⚠ BREAKING CHANGES

* @rendobar/mcp now forwards to the hosted server at https://api.rendobar.com/mcp.
    - The createRendobarMcpServer export is removed.
    - list_storage_files is replaced by the hosted browse_storage tool (storage toolset, on by default).
    - RENDOBAR_API_KEY is required at startup; the key is checked before tools are listed.
    - Tool names, inputs and outputs follow the hosted server; for example get_account returns balanceNanodollars instead of balanceUsd.
    - Local PostHog telemetry is removed; tool calls are recorded by the hosted server instead.

### Features

* forward to the hosted MCP server and keep upload_file local ([#244](https://github.com/rendobar/mcp/issues/244)) ([8ceed74](https://github.com/rendobar/mcp/commit/8ceed74ddca8bda0dd5b06b098da81a80c566aac))

## [1.13.2](https://github.com/rendobar/mcp/compare/v1.13.1...v1.13.2) (2026-12-07)


### Bug Fixes

* **deps:** bump dependency @posthog/mcp to v1.11 ([#219](https://github.com/rendobar/mcp/issues/219)) ([4c77de2](https://github.com/rendobar/mcp/commit/4c77de27a643d82fa7e1fc85f3ff95e1aff866b1))

## [1.13.1](https://github.com/rendobar/mcp/compare/v1.13.0...v1.13.1) (2026-11-29)


### Miscellaneous Chores

* release 1.13.1 ([#232](https://github.com/rendobar/mcp/issues/232)) ([ac9e83b](https://github.com/rendobar/mcp/commit/ac9e83b85b2e1f1b0d4e2c0cc076d3175ca89fe4))

## [1.13.0](https://github.com/rendobar/mcp/compare/v1.12.1...v1.13.0) (2026-10-10)


### Features

* surface output.file.sha256 from get_job ([#187](https://github.com/rendobar/mcp/issues/187)) ([a73f6e3](https://github.com/rendobar/mcp/commit/a73f6e3234a4613627ac005405fd4c7fd6293d0d))

## [1.12.1](https://github.com/rendobar/mcp/compare/v1.12.0...v1.12.1) (2026-09-13)


### Bug Fixes

* **tools:** encode %, ? and # in storage file URIs ([#156](https://github.com/rendobar/mcp/issues/156)) ([b03018f](https://github.com/rendobar/mcp/commit/b03018f135b1955ce9e12306e62050825361169e))

## [1.12.0](https://github.com/rendobar/mcp/compare/v1.11.3...v1.12.0) (2026-09-13)


### Features

* **tools:** connected storage tools and job destinations ([#153](https://github.com/rendobar/mcp/issues/153)) ([fd97db9](https://github.com/rendobar/mcp/commit/fd97db99ed284dea533f6a656f588374fc73962f))

## [1.11.3](https://github.com/rendobar/mcp/compare/v1.11.2...v1.11.3) (2026-09-06)


### Bug Fixes

* **ci:** exempt first-party @rendobar/* from pnpm's release-age gate ([#146](https://github.com/rendobar/mcp/issues/146)) ([7f174d3](https://github.com/rendobar/mcp/commit/7f174d34b71660c8a29e269dd830ace243462982))

## [1.11.2](https://github.com/rendobar/mcp/compare/v1.11.1...v1.11.2) (2026-09-06)


### Bug Fixes

* **deps:** bump dependency @posthog/mcp to ^0.13.0 ([#123](https://github.com/rendobar/mcp/issues/123)) ([53e75b5](https://github.com/rendobar/mcp/commit/53e75b581a5f5b4b2dd61df44e84dbe8f82f205f))

## [1.11.1](https://github.com/rendobar/mcp/compare/v1.11.0...v1.11.1) (2026-09-01)


### Bug Fixes

* identify this server as mcp, not sdk ([#141](https://github.com/rendobar/mcp/issues/141)) ([676728f](https://github.com/rendobar/mcp/commit/676728f6ab53691a05033696ca23a571dd12f1fd))

## [1.11.0](https://github.com/rendobar/mcp/compare/v1.10.0...v1.11.0) (2026-08-04)


### Features

* **tools:** answer list_job_types without an API key ([#116](https://github.com/rendobar/mcp/issues/116)) ([57fec1b](https://github.com/rendobar/mcp/commit/57fec1b4bf3e91485389273d0414b53665b9fa4c))

## [1.10.0](https://github.com/rendobar/mcp/compare/v1.9.1...v1.10.0) (2026-08-04)


### Features

* **mcpb:** declare tools, add listing metadata, and cover every tool with an example ([ebac180](https://github.com/rendobar/mcp/commit/ebac180647c624d5be81c7d5cb3bf47d913478fc))

## [1.9.1](https://github.com/rendobar/mcp/compare/v1.9.0...v1.9.1) (2026-08-04)


### Bug Fixes

* **mcpb:** point manifest author at the GitHub profile ([c4a6db8](https://github.com/rendobar/mcp/commit/c4a6db8b1e3a35d61f6d2fc221e46fd87b8f3c65))

## [1.9.0](https://github.com/rendobar/mcp/compare/v1.8.3...v1.9.0) (2026-08-04)


### Features

* **mcpb:** ship an MCP Bundle for one-click desktop install ([691744d](https://github.com/rendobar/mcp/commit/691744d73d179bea1fb955762ed7b809aba6839c))

## [1.8.3](https://github.com/rendobar/mcp/compare/v1.8.2...v1.8.3) (2026-07-31)


### Bug Fixes

* **deps:** bump dependency @posthog/mcp to ^0.10.0 ([#94](https://github.com/rendobar/mcp/issues/94)) ([acb7fde](https://github.com/rendobar/mcp/commit/acb7fde82bf1a66338600ec9eb63847201de0df1))
* **deps:** bump dependency @rendobar/sdk to v5 ([#95](https://github.com/rendobar/mcp/issues/95)) ([79bf9c9](https://github.com/rendobar/mcp/commit/79bf9c9861f967d70fba6356d07abc9fdeae6e0a))

## [1.8.2](https://github.com/rendobar/mcp/compare/v1.8.1...v1.8.2) (2026-07-30)


### Bug Fixes

* stop advertising a stale job type list ([#97](https://github.com/rendobar/mcp/issues/97)) ([f048af7](https://github.com/rendobar/mcp/commit/f048af713b1ef4e6496c6fdac8a7f494858555aa))

## [1.8.1](https://github.com/rendobar/mcp/compare/v1.8.0...v1.8.1) (2026-07-26)


### Bug Fixes

* rewrite the README, repair the dead docs link and stale job types ([#87](https://github.com/rendobar/mcp/issues/87)) ([780f74a](https://github.com/rendobar/mcp/commit/780f74a2ab8e6779c9c6598b9b2e8f73854ff96e))

## [1.8.0](https://github.com/rendobar/mcp/compare/v1.7.2...v1.8.0) (2026-07-26)


### Features

* read the live job registry without an API key ([#85](https://github.com/rendobar/mcp/issues/85)) ([0b8a115](https://github.com/rendobar/mcp/commit/0b8a1157c34b690c37242ddfaa64515072750c35))

## [1.7.2](https://github.com/rendobar/mcp/compare/v1.7.1...v1.7.2) (2026-07-26)


### Bug Fixes

* repair the dead websiteUrl and guard the registry entry ([#83](https://github.com/rendobar/mcp/issues/83)) ([4056a53](https://github.com/rendobar/mcp/commit/4056a533f5e7867ccdc162d921840a938583c4c5))

## [1.7.1](https://github.com/rendobar/mcp/compare/v1.7.0...v1.7.1) (2026-07-26)


### Bug Fixes

* serve registry icons from cdn.rendobar.com ([#80](https://github.com/rendobar/mcp/issues/80)) ([a79b335](https://github.com/rendobar/mcp/commit/a79b335287c4467b297692cc00643676d3fcca06))

## [1.7.0](https://github.com/rendobar/mcp/compare/v1.6.0...v1.7.0) (2026-07-26)


### Features

* publish registry entry under com.rendobar namespace ([#78](https://github.com/rendobar/mcp/issues/78)) ([ce8356a](https://github.com/rendobar/mcp/commit/ce8356abc157c1c673fd9ed154b5e1302b16e3ab))

## [1.6.0](https://github.com/rendobar/mcp/compare/v1.5.0...v1.6.0) (2026-07-26)


### Features

* job chaining input + list_job_types discovery tool ([#76](https://github.com/rendobar/mcp/issues/76)) ([17a6ef1](https://github.com/rendobar/mcp/commit/17a6ef1a9b0b0003036f4e40bca4b1ce1cdf163f))

## [1.5.0](https://github.com/rendobar/mcp/compare/v1.4.0...v1.5.0) (2026-07-25)


### Features

* get_job wait mode, output schemas, retryable errors ([#74](https://github.com/rendobar/mcp/issues/74)) ([6f2f17d](https://github.com/rendobar/mcp/commit/6f2f17ddb65070bba79a58212cee7c373b44e964))

## [1.4.0](https://github.com/rendobar/mcp/compare/v1.3.0...v1.4.0) (2026-07-20)


### Features

* PostHog MCP Analytics (anonymous, params redacted, opt-out) ([#70](https://github.com/rendobar/mcp/issues/70)) ([53339e0](https://github.com/rendobar/mcp/commit/53339e00d2044634f5deb3f6b225378dd05e6d59))

## [1.3.0](https://github.com/rendobar/mcp/compare/v1.2.2...v1.3.0) (2026-06-13)


### Features

* document optional ffmpeg compute (gpu) param in submit_job ([#43](https://github.com/rendobar/mcp/issues/43)) ([1352a55](https://github.com/rendobar/mcp/commit/1352a55b4f5ec84eb8f617c18a5068096b048d1e))

## [1.2.2](https://github.com/rendobar/mcp/compare/v1.2.1...v1.2.2) (2026-06-10)


### Bug Fixes

* adopt @rendobar/sdk v3 upload API ([#41](https://github.com/rendobar/mcp/issues/41)) ([e5e3d38](https://github.com/rendobar/mcp/commit/e5e3d38493ea0f84fe7324bca0c7c5530698a489))

## [1.2.1](https://github.com/rendobar/mcp/compare/v1.2.0...v1.2.1) (2026-06-08)


### Bug Fixes

* align advertised job types and resolve CodeQL alerts ([#39](https://github.com/rendobar/mcp/issues/39)) ([62dac73](https://github.com/rendobar/mcp/commit/62dac73030529e75f9c75097cc7cdd260edc171c))

## [1.2.0](https://github.com/rendobar/mcp/compare/v1.1.0...v1.2.0) (2026-06-06)


### Features

* boot without an API key + Glama listing fixes ([#28](https://github.com/rendobar/mcp/issues/28)) ([6fcf70c](https://github.com/rendobar/mcp/commit/6fcf70c5e9df363c0001f50d08bb6ab68a55c5a3))

## [1.1.0](https://github.com/rendobar/mcp/compare/v1.0.6...v1.1.0) (2026-06-06)


### Features

* align ffmpeg input sources and served output ([#26](https://github.com/rendobar/mcp/issues/26)) ([10a96cf](https://github.com/rendobar/mcp/commit/10a96cfe204d4aeefc8f40ebf0f34c93eb1f5153))

## [1.0.6](https://github.com/rendobar/mcp/compare/v1.0.5...v1.0.6) (2026-06-01)


### Bug Fixes

* **registry:** add required per-package transport to server.json ([#23](https://github.com/rendobar/mcp/issues/23)) ([40920b4](https://github.com/rendobar/mcp/commit/40920b4f5ed6b81def6a6afe0a0a2a047f7e3918))

## [1.0.5](https://github.com/rendobar/mcp/compare/v1.0.4...v1.0.5) (2026-06-01)


### Bug Fixes

* **registry:** correct server.json schema for MCP registry publish ([#20](https://github.com/rendobar/mcp/issues/20)) ([9d823eb](https://github.com/rendobar/mcp/commit/9d823eb1f10b528158b1e3614a3eb14f55340a5e))

## [1.0.4](https://github.com/rendobar/mcp/compare/v1.0.3...v1.0.4) (2026-06-01)


### Bug Fixes

* **ci:** smoke test broken on npm 11 — install + run bin directly ([#18](https://github.com/rendobar/mcp/issues/18)) ([660407b](https://github.com/rendobar/mcp/commit/660407bf5edf2ca708b419e076ed4707e30420be))

## [1.0.3](https://github.com/rendobar/mcp/compare/v1.0.2...v1.0.3) (2026-05-31)


### Bug Fixes

* **ci:** smoke retry defeated by errexit; make npm publish idempotent ([#14](https://github.com/rendobar/mcp/issues/14)) ([d285c88](https://github.com/rendobar/mcp/commit/d285c8842b9747033603401809165c6d6820d22a))

## [1.0.2](https://github.com/rendobar/mcp/compare/v1.0.1...v1.0.2) (2026-05-31)


### Bug Fixes

* **ci:** mcp-publisher is a Go binary from GH Releases, not npm ([c32d5b1](https://github.com/rendobar/mcp/commit/c32d5b157aef1884012db65c19c286b32cefe32e))
* **ci:** smoke test — pass --version through npx unambiguously, log exit + raw output ([653d3e0](https://github.com/rendobar/mcp/commit/653d3e0dc458c5a026103f6b301d7e36b99afb0b))

## [1.0.1](https://github.com/rendobar/mcp/compare/v1.0.0...v1.0.1) (2026-05-01)


### Bug Fixes

* upload_file Blob body, jobTimeoutMin seconds, instructions only raw.ffmpeg ([1d4666f](https://github.com/rendobar/mcp/commit/1d4666f44af7fa99ac60989775cff7075d7eb000))

## [1.0.0](https://github.com/rendobar/mcp/compare/v1.0.0...v1.0.0) (2026-04-30)


### Features

* add JSON-to-stderr logger with console patching ([9a49496](https://github.com/rendobar/mcp/commit/9a4949656a5ae66e805dcf55f59c6f34de385f2e))
* add parseConfig with flag-env-file priority chain ([d0ca0f1](https://github.com/rendobar/mcp/commit/d0ca0f126c7fa5d4d1de57145a832588f4639182))
* add resolveSafe with realpath and roots enforcement ([6ab9511](https://github.com/rendobar/mcp/commit/6ab9511c0b1bb347480d728241173d6f59223200))
* add server bones — context, instructions, McpServer factory, stdio bin ([7a30eaa](https://github.com/rendobar/mcp/commit/7a30eaa0b42dc9824bb34981e59aba2e9bfdde7a))
* add withErrorMapping wrapper backed by ApiError ([6ebe836](https://github.com/rendobar/mcp/commit/6ebe8365c82bbd4c990845c47a9d6baea6557d62))
* **tools:** add defineTool helper and registerToolDef wrapper ([5ead016](https://github.com/rendobar/mcp/commit/5ead016b4faa430386e632dcb7e5407f8053c45c))
* **tools:** add get_account and list_jobs read-only tools + wire registerTools ([861207c](https://github.com/rendobar/mcp/commit/861207c00df5095c75c0b6201fb116e901ae9176))
* **tools:** add get_job, submit_job, cancel_job with active-types snapshot ([9c0ea81](https://github.com/rendobar/mcp/commit/9c0ea818cf53fb20fc4fc9881c4425f0f534ddd0))
* **tools:** add upload_file with size gate, cancellation, progress notifications ([56cd505](https://github.com/rendobar/mcp/commit/56cd505a7f2fddf34d3db0db7e847db029b35ef0))


### Bug Fixes

* **test:** wait for full JSON-RPC frame, bump ceiling to 10s for slow Windows CI ([f61a51e](https://github.com/rendobar/mcp/commit/f61a51e844b82bc2dfccb0be8c529349d342fda2))
* **test:** widen durationMs timing tolerance for fast CI runners ([1918ff5](https://github.com/rendobar/mcp/commit/1918ff53e802e4ba89ad1adad4accc4e182653ff))
* **tools:** destroy read stream on abort to release Windows file handles ([1402768](https://github.com/rendobar/mcp/commit/140276856c4939b34626b5ae136c3260520be5c6))

## Changelog
