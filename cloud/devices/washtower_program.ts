// Remote program for the WKGX201HWA WashTower handlers (F3S1CWK__, W3S1CVK2EVS_D_US): the settings the next
// remote start will use, exposed as select/switch entities, plus Run programme / Pause / Power off buttons.
//
// The program mirrors the panel: while nobody has edited it from Home Assistant it follows whatever the
// appliance reports, and a dial change on the panel always takes over again. Choosing a course applies
// that course's defaults, and the selects and switches only offer what the course allows on the panel.
// Each handler lists its courses; the appliance itself still refuses a start unless Remote Start was
// armed at the panel.

import { type ComponentInfo } from '../homeassistant'

export type CourseSpec = {
    // per select field: the allowed values (one entry = fixed) and the course default
    selects: Record<string, { options: string[]; default: string }>
    // per switch field the course lets you change: its default
    switches: Record<string, boolean>
    // switches the course fixes (e.g. TurboWash always on for Normal): sent, but not offered
    locked?: Record<string, boolean>
}

export type ProgramField = { key: string; name: string; icon: string; kind: 'select' | 'switch' }

// While `field` is `value`, the `clears` fields do not apply (e.g. Steam takes over temperature and soil).
export type ProgramRule = { field: string; value: string; clears: string[] }

export class Program {
    values: Record<string, string> = {}
    // set once the program is edited from Home Assistant; cleared by a start or a panel dial change
    edited = false
    private deviceCourse: string | undefined

    constructor(
        readonly courses: Record<string, CourseSpec>,
        readonly fields: ProgramField[],
        readonly rules: ProgramRule[] = [],
    ) {
        // until the appliance reports its dial, offer the first course
        this.values = this.defaults(Object.keys(courses)[0])
    }

    options(field: string): string[] {
        if (field === 'course') return Object.keys(this.courses)
        const course = this.courses[this.values.course]
        if (!course) return []
        if (this.cleared().has(field)) return []
        // a switch the course does not list (or fixes) is not available on it
        if (this.fields.find((f) => f.key === field)?.kind === 'switch')
            return field in course.switches ? ['ON', 'OFF'] : []
        return course.selects[field]?.options ?? []
    }

    // changes whenever a select's options do, i.e. when the discovery config must be republished
    optionsKey(): string {
        return JSON.stringify(this.fields.filter((f) => f.kind === 'select').map((f) => this.options(f.key)))
    }

    // whether Home Assistant should offer the field at all for the current course
    available(field: string): boolean {
        return this.options(field).length > 0
    }

    private cleared(): Set<string> {
        const out = new Set<string>()
        for (const r of this.rules) if (this.values[r.field] === r.value) r.clears.forEach((c) => out.add(c))
        return out
    }

    // fields cleared by a rule read empty; when the rule stops applying they get the course default back
    private applyRules() {
        const spec = this.courses[this.values.course]
        if (!spec) return
        const cleared = this.cleared()
        for (const r of this.rules)
            for (const c of r.clears) {
                if (cleared.has(c)) this.values[c] = ''
                else if (!this.values[c] && spec.selects[c]) this.values[c] = spec.selects[c].default
            }
    }

    private defaults(course: string) {
        const spec = this.courses[course]
        const values: Record<string, string> = { course }
        for (const [k, sel] of Object.entries(spec.selects)) values[k] = sel.default
        for (const [k, def] of Object.entries({ ...spec.switches, ...spec.locked })) values[k] = def ? 'ON' : 'OFF'
        return values
    }

    // Follow the panel. Returns true when the program changed.
    followDevice(device: Record<string, string | undefined>): boolean {
        const course = device.course
        if (!course || !this.courses[course]) return false
        if (course !== this.deviceCourse) {
            // a turn of the dial; the first report after power-on is not one, so a program prepared
            // while the appliance was off survives switching it on
            if (this.deviceCourse !== undefined) this.edited = false
            this.deviceCourse = course
        }
        if (this.edited) return false
        const spec = this.courses[course]
        const next = this.defaults(course)
        for (const [k, sel] of Object.entries(spec.selects)) {
            const v = device[k]
            if (v !== undefined && sel.options.includes(v)) next[k] = v
        }
        for (const k of Object.keys(spec.switches)) {
            const v = device[k]
            if (v === 'ON' || v === 'OFF') next[k] = v
        }
        const before = JSON.stringify(this.values)
        this.values = next
        this.applyRules()
        return JSON.stringify(this.values) !== before
    }

    deviceOff() {
        this.deviceCourse = undefined
    }

    // An edit from Home Assistant. Returns false for a value the current course does not allow.
    set(field: string, value: string): boolean {
        if (field === 'course') {
            if (!this.courses[value]) return false
            this.values = this.defaults(value)
        } else {
            if (!this.options(field).includes(value)) return false
            this.values[field] = value
        }
        this.applyRules()
        this.edited = true
        return true
    }
}

export function programComponents(
    program: Program,
    labelPrefix = 'Set',
): Record<string, ComponentInfo & Record<string, unknown>> {
    const components: Record<string, ComponentInfo & Record<string, unknown>> = {}
    for (const f of program.fields) {
        const base = {
            unique_id: `$deviceid-set_${f.key}`,
            state_topic: `$this/set_${f.key}`,
            command_topic: `$this/set_${f.key}/set`,
            name: `${labelPrefix} ${f.name}`,
            icon: f.icon,
        }
        if (f.kind === 'select') {
            const options = program.options(f.key)
            components[`set_${f.key}`] = {
                platform: 'select',
                ...base,
                // a select with an empty option list is rejected by Home Assistant
                options: options.length ? options : ['—'],
            }
        } else {
            components[`set_${f.key}`] = {
                platform: 'switch',
                ...base,
                payload_on: 'ON',
                payload_off: 'OFF',
                // unavailable on courses that do not offer it
                availability_mode: 'all',
                availability: [
                    { topic: '$this/availability' },
                    {
                        topic: `$this/set_${f.key}_available`,
                        payload_available: 'ON',
                        payload_not_available: 'OFF',
                    },
                ],
            }
        }
    }
    components.run_programme = {
        platform: 'button',
        unique_id: '$deviceid-run_programme',
        command_topic: '$this/run_programme/set',
        payload_press: 'PRESS',
        name: 'Run programme',
        icon: 'mdi:play',
        // usable only while Remote Start is armed at the panel
        availability_mode: 'all',
        availability: [
            { topic: '$this/availability' },
            { topic: '$this/remote_start', payload_available: 'ON', payload_not_available: 'OFF' },
        ],
    }
    components.pause = {
        platform: 'button',
        unique_id: '$deviceid-pause',
        command_topic: '$this/pause/set',
        payload_press: 'PRESS',
        name: 'Pause',
        icon: 'mdi:pause',
        availability_mode: 'all',
        availability: [
            { topic: '$this/availability' },
            { topic: '$this/power', payload_available: 'ON', payload_not_available: 'OFF' },
        ],
    }
    components.power_off = {
        platform: 'button',
        unique_id: '$deviceid-power_off',
        command_topic: '$this/power_off/set',
        payload_press: 'PRESS',
        name: 'Power off',
        icon: 'mdi:power',
        availability_mode: 'all',
        availability: [
            { topic: '$this/availability' },
            { topic: '$this/power', payload_available: 'ON', payload_not_available: 'OFF' },
        ],
    }
    components.command_result = {
        platform: 'sensor',
        unique_id: '$deviceid-command_result',
        state_topic: '$this/command_result',
        name: 'Last command',
        icon: 'mdi:console-line',
        entity_category: 'diagnostic',
    }
    return components
}

// Publishes the program's values and which switches the course offers.
export function publishProgramValues(program: Program, publish: (prop: string, value: string) => void) {
    for (const f of program.fields) {
        const v = program.values[f.key]
        publish(`set_${f.key}`, v ? v : f.kind === 'switch' ? 'OFF' : '\u2014')
        if (f.kind === 'switch') publish(`set_${f.key}_available`, program.available(f.key) ? 'ON' : 'OFF')
    }
}
