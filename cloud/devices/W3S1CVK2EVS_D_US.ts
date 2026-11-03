import { type ComponentInfo, type DeviceDiscovery } from '../homeassistant'
import { allowExtendedType } from '@/util/casting'
import RV13D5JSD_D_US, { COURSE, DRY_LEVEL, TEMP } from './RV13D5JSD_D_US'
import {
    Program,
    programComponents,
    publishProgramValues,
    type CourseSpec,
    type ProgramField,
} from './washtower_program'

// Dryer half of the LG WashTower (ThinQ2 deviceType 222, model W3S1CVK2EVS_D_US); the washer half is
// F3S1CWK__. It sends the RV13D5JSD record under class 0x34 instead of 0x30, one byte longer
// (30-byte status blocks, marker 0x1c), with every offset unchanged relative to the marker. Course,
// time, dry level, temperature, Time Dry, Signal, option bits and the Drying/Pause phases were checked
// against the panel while walking the dial and buttons on a real unit.
//
// Differences from the RV13D5JSD handler:
// - FLAGS (rec[15]) bit 0x01 is Control Lock, and OPT2 (rec[16]) bit 0x01 is Remote Start. The panel
//   also sets the latter on its own for the length of a cycle, same as the ThinQ Remote indicator.
// - This panel has no Damp Dry Signal option, so that entity is dropped.
// - No status request has been captured for this model, so none is sent. The family's F0 24 power-off
//   (01) and pause (04) both worked on the real dryer.
// - FLAGS bit 0x40 follows the drum light (Wrinkle Care long-press), not the run state; not exposed.
// - rec[18:20] is the energy used by the current cycle in Wh, restarting from 0 with each cycle. Two
//   20-minute Time Dry runs ended on 68 and 69, and the ThinQ app's energy monitor showed 137 Wh for the day.

const CLASS_BYTE = 0x34
const STATUS_LENGTH = 30
const MARKER = 0x1c

const FLAGS_OFFSET = 15
const OPT2_OFFSET = 16
const FLAG_CHILD_LOCK = 0x01
const OPT2_REMOTE_START = 0x01
const ENERGY_OFFSET = 18

type SensorInfo = ComponentInfo & { state_topic: string; icon: string; [key: string]: unknown }

// ---- remote program ------------------------------------------------------------------------------
// The start command is F0 26 followed by 21 bytes, captured from the ThinQ cloud's WMStart while
// bridged, one setting at a time:
//   [0] course  [3] temp  [6] Time Dry (1..5 = 20..60 min)  [10] course again  [15] dry level
//   [7] Control Lock 0x01, Reduce Static 0x02, Easy Iron 0x04, Damp Dry Signal 0x08, Wrinkle Care 0x10
//   [8] Remote Start 0x01, Energy Saver 0x02, Steam 0x04, always 0x40  [16] load items (Steam Fresh)
// Pause and power off use the family-wide F0 24 commands (PAUSE 04, POWEROFF 01).
const START = 0x26
const START_LENGTH = 21
const PAUSE = 'F024040100'
const POWER_OFF = 'F024010100'

const COURSE_TIME_DRY = 'Time Dry'
// Labels, not bare numbers: Home Assistant templates turn '20' into the number 20.
const TIME_DRY = ['20 min', '30 min', '40 min', '50 min', '60 min']
const ALL_TEMPS = ['Ultra Low', 'Low', 'Medium', 'Mid High', 'High']
const ALL_DRY = ['Damp', 'Less', 'Normal', 'More', 'Very']
// Steam Fresh's item count (LOADITEM_1..6); the panel's own Steam Fresh uses 2. Steam Fresh only
// starts remotely with a count set.
const LOAD_ITEMS = ['1 item', '2 items', '3 items', '4 items', '5 items', '6 items']
const NONE = { options: [], default: '' }

function course(
    temp: [string[], string],
    dry: [string[], string] | null,
    extra: 'time_dry' | 'load_items' | null = null,
): CourseSpec {
    return {
        selects: {
            temp: { options: temp[0], default: temp[1] },
            dry_level: dry ? { options: dry[0], default: dry[1] } : NONE,
            time_dry: extra === 'time_dry' ? { options: TIME_DRY, default: '40 min' } : NONE,
            load_items: extra === 'load_items' ? { options: LOAD_ITEMS, default: '2 items' } : NONE,
        },
        // The panel cannot select Energy Saver, but every course accepted it in a remote start: the
        // panel's indicator lights, the status reports it and the estimated time grows.
        switches: { wrinkle_care: false, reduce_static: false, steam: false, energy_saver: false },
    }
}

// Per course: the temperatures and dry levels the panel allows, from stepping through every course's
// buttons on the real dryer; defaults from this model's modelJSON Course table.
const PROGRAM_COURSES: Record<string, CourseSpec> = {
    Normal: course([['Mid High'], 'Mid High'], [ALL_DRY, 'Normal']),
    'Heavy Duty': course([['High'], 'High'], [ALL_DRY, 'Normal']),
    Delicates: course([['Low'], 'Low'], [ALL_DRY, 'Normal']),
    'Small Load': course([['High'], 'High'], [['Normal', 'More', 'Very'], 'Normal']),
    Bedding: course([['Medium'], 'Medium'], [['Normal', 'More', 'Very'], 'Normal']),
    'Steam Fresh': course([ALL_TEMPS, 'Mid High'], null, 'load_items'),
    [COURSE_TIME_DRY]: course([ALL_TEMPS, 'High'], null, 'time_dry'),
    // the course stored in the Downloaded dial position on the test dryer
    'Low Temp Dry': course([['Low'], 'Low'], [ALL_DRY, 'Normal']),
}

const PROGRAM_FIELDS: ProgramField[] = [
    { key: 'course', name: 'course', icon: 'mdi:tshirt-crew', kind: 'select' },
    { key: 'temp', name: 'temperature', icon: 'mdi:thermometer', kind: 'select' },
    { key: 'dry_level', name: 'dry level', icon: 'mdi:water-percent', kind: 'select' },
    { key: 'time_dry', name: 'time dry', icon: 'mdi:timer-outline', kind: 'select' },
    { key: 'load_items', name: 'load items', icon: 'mdi:hanger', kind: 'select' },
    { key: 'wrinkle_care', name: 'Wrinkle Care', icon: 'mdi:tshirt-crew-outline', kind: 'switch' },
    { key: 'reduce_static', name: 'Reduce Static', icon: 'mdi:flash-off-outline', kind: 'switch' },
    { key: 'steam', name: 'Steam', icon: 'mdi:kettle-steam', kind: 'switch' },
    { key: 'energy_saver', name: 'Energy Saver', icon: 'mdi:leaf', kind: 'switch' },
]

export function startCommand(values: Record<string, string>): Buffer {
    const b = Buffer.alloc(2 + START_LENGTH)
    b[0] = 0xf0
    b[1] = START
    const course = COURSE.unmap(values.course) ?? 0
    b[2 + 0] = course
    b[2 + 10] = course
    b[2 + 3] = TEMP.unmap(values.temp) ?? 0
    const minutes = TIME_DRY.indexOf(values.time_dry)
    b[2 + 6] = values.course === COURSE_TIME_DRY && minutes >= 0 ? minutes + 1 : 0
    b[2 + 7] = (values.reduce_static === 'ON' ? 0x02 : 0) | (values.wrinkle_care === 'ON' ? 0x10 : 0)
    // remote start is armed whenever a start can be accepted, and the ThinQ app sends it set
    b[2 + 8] = 0x40 | 0x01 | (values.energy_saver === 'ON' ? 0x02 : 0) | (values.steam === 'ON' ? 0x04 : 0)
    b[2 + 15] = DRY_LEVEL.unmap(values.dry_level) ?? 0
    b[2 + 16] = LOAD_ITEMS.indexOf(values.load_items) + 1
    return b
}

export default class Device extends RV13D5JSD_D_US {
    protected classByte = CLASS_BYTE
    protected statusLength = STATUS_LENGTH
    protected marker = MARKER
    // created on first use: the parent's constructor already calls setConfig
    private _program?: Program
    private baseConfig?: DeviceDiscovery
    private programOptions: string | undefined

    get program() {
        return (this._program ??= new Program(PROGRAM_COURSES, PROGRAM_FIELDS))
    }

    // The parent's constructor publishes its discovery config through here, so adjusting it in this
    // override means Home Assistant never sees the RV13D5JSD-only entities.
    setConfig(config: DeviceDiscovery) {
        const components = { ...config.components }
        delete components.power_off
        delete components.damp_dry_signal
        components.remote_start = allowExtendedType<ComponentInfo, SensorInfo>({
            platform: 'binary_sensor',
            unique_id: '$deviceid-remote_start',
            state_topic: '$this/remote_start',
            name: 'Remote start',
            icon: 'mdi:remote',
        })
        components.child_lock = allowExtendedType<ComponentInfo, SensorInfo>({
            platform: 'binary_sensor',
            unique_id: '$deviceid-child_lock',
            state_topic: '$this/child_lock',
            name: 'Control lock',
            icon: 'mdi:lock',
        })
        components.energy = allowExtendedType<ComponentInfo, SensorInfo>({
            platform: 'sensor',
            unique_id: '$deviceid-energy',
            state_topic: '$this/energy',
            name: 'Energy',
            device_class: 'energy',
            state_class: 'total_increasing',
            unit_of_measurement: 'Wh',
            icon: 'mdi:lightning-bolt',
        })
        this.baseConfig = { ...config, components }
        this.publishProgram()
    }

    // The program selects only offer what the current course allows, so their discovery config is
    // republished whenever those options change.
    private publishProgramConfig() {
        if (!this.baseConfig) return
        this.programOptions = this.program.optionsKey()
        super.setConfig({
            ...this.baseConfig,
            components: { ...this.baseConfig.components, ...programComponents(this.program) },
        })
    }

    private publishProgram() {
        if (!this.baseConfig) return
        if (this.program.optionsKey() !== this.programOptions) this.publishProgramConfig()
        publishProgramValues(this.program, (prop, value) => this.publishProperty(prop, value))
    }

    setProperty(prop: string, value: string) {
        if (prop.startsWith('set_')) {
            const field = prop.slice('set_'.length)
            if (this.program.set(field, value)) this.publishProgram()
            // a value the course does not allow: put the select back
            else
                this.HA.publishProperty(
                    this.id,
                    prop,
                    this.program.values[field] ||
                        (PROGRAM_FIELDS.find((f) => f.key === field)?.kind === 'switch' ? 'OFF' : '\u2014'),
                )
        } else if (prop === 'run_programme' && value === 'PRESS') {
            const v = this.program.values
            this.publishProperty(
                'command_result',
                `Start sent: ${[v.course, v.temp, v.dry_level].filter((x) => x).join(' \u00b7 ')}`,
            )
            this.send(startCommand(v))
            this.program.edited = false
        } else if (prop === 'pause' && value === 'PRESS') {
            this.publishProperty('command_result', 'Pause sent')
            this.send(Buffer.from(PAUSE, 'hex'))
        } else if (prop === 'power_off' && value === 'PRESS') {
            this.publishProperty('command_result', 'Power off sent')
            this.send(Buffer.from(POWER_OFF, 'hex'))
        }
    }

    publishProperty(prop: string, value: string | number | undefined) {
        if (prop === 'damp_dry_signal') return
        super.publishProperty(prop, value)
    }

    start() {}

    protected processStatus(status: Buffer) {
        const rec = status.subarray(1)
        if (rec[0] !== this.marker) return

        super.processStatus(status)
        this.publishProperty('child_lock', (rec[FLAGS_OFFSET] & FLAG_CHILD_LOCK) !== 0 ? 'ON' : 'OFF')
        this.publishProperty('remote_start', (rec[OPT2_OFFSET] & OPT2_REMOTE_START) !== 0 ? 'ON' : 'OFF')
        this.publishProperty('energy', rec.readUInt16BE(ENERGY_OFFSET))

        // rec[1] is the phase; 0 = off
        if (rec[1] === 0) this.program.deviceOff()
        if (rec[1] !== 0) {
            const timeDry = rec[10]
            const changed = this.program.followDevice({
                course: COURSE.map(rec[6]),
                temp: TEMP.map(rec[9]),
                dry_level: DRY_LEVEL.map(rec[8]),
                time_dry: timeDry >= 1 && timeDry <= 5 ? TIME_DRY[timeDry - 1] : undefined,
                load_items: rec[23] >= 1 && rec[23] <= 6 ? LOAD_ITEMS[rec[23] - 1] : undefined,
                wrinkle_care: (rec[FLAGS_OFFSET] & 0x10) !== 0 ? 'ON' : 'OFF',
                reduce_static: (rec[FLAGS_OFFSET] & 0x02) !== 0 ? 'ON' : 'OFF',
                steam: (rec[OPT2_OFFSET] & 0x04) !== 0 ? 'ON' : 'OFF',
                energy_saver: (rec[OPT2_OFFSET] & 0x02) !== 0 ? 'ON' : 'OFF',
            })
            if (changed) this.publishProgram()
        }
    }
}
