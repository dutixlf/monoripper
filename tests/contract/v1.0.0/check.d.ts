import { type AppDefinition } from './definitions.js';
export interface ImportDiagnostic {
    code: string;
    file: string;
    line: number;
    column: number;
    message: string;
}
/** Static import analysis. Never imports or evaluates application modules. */
export declare function checkApp(app: AppDefinition, settings?: {
    root?: string;
}): ImportDiagnostic[];
