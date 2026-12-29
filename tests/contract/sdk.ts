/**
 * Compile-time contract with code written for 1.0.0, checked by `bun run typecheck`. Nothing here runs.
 * Compared as TypeScript compares a caller: what 1.0.0 callers pass must be accepted, and what they receive must still fit.
 */
import * as sdk from '../../src/index'
import type * as current from '../../src/index'
import type * as v1 from './v1.0.0/index'

/** Every value 1.0.0 exported exists, takes the same arguments and returns at least the same. */
export const values: typeof v1 = sdk

type Fits<Given, Expected> = [Given] extends [Expected] ? true : { incompatible: Given; with: Expected }
const compatible = <_Check extends true>() => {}

// Written by callers: a 1.0.0 value must fit the current type.
compatible<Fits<v1.AppDefinition, current.AppDefinition>>()
compatible<Fits<v1.ContextSpec, current.ContextSpec>>()
compatible<Fits<v1.ContextDefinition, current.ContextDefinition>>()
compatible<Fits<v1.ResourceDefinition<string>, current.ResourceDefinition<string>>>()
compatible<Fits<v1.RuntimeConfig, current.RuntimeConfig>>()
compatible<Fits<v1.ReleaseRuntimeConfig, current.ReleaseRuntimeConfig>>()
compatible<Fits<v1.ServeOptions, current.ServeOptions>>()
compatible<Fits<v1.ReleaseServeOptions, current.ReleaseServeOptions>>()
compatible<Fits<v1.RegistryConfig, current.RegistryConfig>>()
compatible<Fits<v1.NodeConfig, current.NodeConfig>>()
compatible<Fits<v1.ControlClientOptions, current.ControlClientOptions>>()
compatible<Fits<v1.RegistryEndpoint, current.RegistryEndpoint>>()
compatible<Fits<v1.SetContextRequest, current.SetContextRequest>>()
compatible<Fits<v1.ServiceFetchInit, current.ServiceFetchInit>>()
compatible<Fits<v1.BunServeHandlers<{ id: string }>, current.BunServeHandlers<{ id: string }>>>()

// Received by callers: a current value must fit the 1.0.0 type.
compatible<Fits<current.Runtime, v1.Runtime>>()
compatible<Fits<current.ControlClient, v1.ControlClient>>()
compatible<Fits<current.ControlStatus, v1.ControlStatus>>()
compatible<Fits<current.Operation, v1.Operation>>()
compatible<Fits<current.WorkerStatus, v1.WorkerStatus>>()
compatible<Fits<current.NodeStatus, v1.NodeStatus>>()
compatible<Fits<current.ContextInput, v1.ContextInput>>()
compatible<Fits<current.RequestContext, v1.RequestContext>>()
compatible<Fits<current.Services, v1.Services>>()
compatible<Fits<current.PackResult, v1.PackResult>>()
compatible<Fits<current.ReleaseManifest, v1.ReleaseManifest>>()
compatible<Fits<current.ImportDiagnostic, v1.ImportDiagnostic>>()
compatible<Fits<current.Registry, v1.Registry>>()
compatible<Fits<current.NodeAgent, v1.NodeAgent>>()

// Proves that the comparison can fail and that the baseline did not resolve to `any`.
// @ts-expect-error A new required option would break existing configs.
compatible<Fits<v1.RuntimeConfig, current.RuntimeConfig & { added: string }>>()
// @ts-expect-error A removed result field would break existing callers.
compatible<Fits<Omit<current.Operation, 'phase'>, v1.Operation>>()
