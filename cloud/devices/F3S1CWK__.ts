import HADevice from './base'
import { Device as Thinq2Device } from '../thinq2/device'
import { type Connection, type DeviceDiscovery } from '../homeassistant'
import { type Metadata } from '../thinq'
import { allowExtendedType } from '@/util/casting'
import AABBDevice from './aabb_device'
import { Enum } from '@/util/enum'
import {
    Program,
    programComponents,
    publishProgramValues,
    type CourseSpec,
    type ProgramField,
} from './washtower_program'

// Washer half of the LG WashTower (ThinQ2 deviceType 221, model F3S1CWK__); the dryer half is
// W3S1CVK2EVS_D_US. Plain AABB framing under class 0x33:
//   0xEC        two stacked 45-byte status blocks (old, current); we read the current one.
//   0xEB        one status block, sent after the appliance (re)connects.
//   0x72        short frame announcing that remote control was enabled (C9) or disabled (C8). It fires
//               when Remote Start is armed and whenever a cycle starts, pauses or ends — not decoded.
//   0x31, 0xBD, 0xCD, 0xD8, 0xE2  identity, full dumps and keepalives — not decoded.
//
// Inside the block, the record leads with a 0x2b marker and follows the washer half of
// WTL_FXU_BDV_NA_01's 95-byte state block field for field, shifted by one (that block has no marker),
// but carries only the washer half. The course codes are the WTL ones; the temperature and spin codes
// are not, so all tables here are this model's own. Every field below was checked against the control
// panel by walking the dial, stepping each setting through all of its positions, toggling each option,
// and running a Rinse+Spin cycle with a pause.

const CLASS_BYTE = 0x33
const STATUS_LENGTH = 45
const RECORD_MARKER = 0x2b

// Offsets below are relative to the record's own 0x2b marker (rec[0]).
const SOIL_OFFSET = 2
const TEMP_OFFSET = 3
// rec[4] is the extra rinse setting, 0x0e for none and counting up from there.
const EXTRA_RINSE_OFFSET = 4
const EXTRA_RINSE_NONE = 0x0e
const SPIN_OFFSET = 5
const COURSE_OFFSET = 6
// Both times are 16-bit minute counts. Initial time pins once a cycle starts while remaining counts down.
const REMAINING_TIME_OFFSET = 14
const INITIAL_TIME_OFFSET = 16
// Energy used by the current cycle in Wh, WTL's courseSpendPower. It restarts from 0 with each cycle
// and read 41 at the end of a Rinse+Spin the LG cloud reported as courseSpendPower 42.
const ENERGY_OFFSET = 18
// The course stored in the Downloaded dial position, valid while COURSE_OFFSET reads 0xff.
const DOWNLOADED_COURSE_OFFSET = 21
const STATE_OFFSET = 22
// rec[25] is the load level: 0 while the washer will size the load itself (Normal), 7 otherwise.
const LOAD_LEVEL_OFFSET = 25
// rec[28]: the total number of rinses the cycle will do, extra rinses included.
const RINSE_COUNT_OFFSET = 28
// rec[29]: washes since the last Tub Clean; went up by one when the Rinse+Spin cycle ended.
const TCL_COUNT_OFFSET = 29
const SIGNAL_OFFSET = 30

const OPT1_OFFSET = 35
const OPT1_TURBO_WASH = 0x20
const OPT1_PRE_WASH = 0x40
const OPT2_OFFSET = 36
const OPT2_STEAM = 0x10
const OPT3_OFFSET = 38
// Lit by the panel's Remote indicator: set when Remote Start is armed, and by the washer itself for the
// length of a cycle. The door lock is not reported separately.
const OPT3_REMOTE_START = 0x10
const OPT3_CHILD_LOCK = 0x20
const OPT4_OFFSET = 40
const OPT4_EXTRA_RINSE = 0x40

const STATE_OFF = 0x00
const STATE_END = 0x10
const COURSE_DOWNLOADED = 0xff

// ---- commands ------------------------------------------------------------------------------------
// Commands are F0 E5 00 02 01 FF <n> followed by n key/value pairs, the form the ThinQ cloud's vtCtrl
// takes on the wire (captured while bridged). The washer answers with an E6 frame carrying one return
// code per key, then its state block. Seen on the real washer: 0x11 a setting taken, 0x00 the control
// taken, 0x0c a setting the course does not have, 0x14 a start refused, 0x03 while off. A start that
// also carries a setting the course does not have is refused, so only the course's own settings are sent.
const CMD_PREFIX = [0xf0, 0xe5, 0x00, 0x02, 0x01, 0xff]
const KEY_POWER = 0x02
const KEY_CONTROL = 0x03
const KEY_COURSE = 0x0a
const KEY_SOIL = 0x1e
const KEY_TEMP = 0x1f
const KEY_RINSE = 0x20
const KEY_SPIN = 0x21
const KEY_PRE_WASH = 0x34
const KEY_TURBO_WASH = 0x35
const KEY_STEAM = 0x3e
const CONTROL_START = 0x01
const CONTROL_PAUSE = 0x02
const RESPONSE_TYPE = 0xe6
const RESULT_OK = [0x00, 0x11]
const KEY_NAMES: Record<number, string> = {
    [KEY_POWER]: 'power',
    [KEY_CONTROL]: 'start/pause',
    [KEY_COURSE]: 'course',
    [KEY_SOIL]: 'soil',
    [KEY_TEMP]: 'temperature',
    [KEY_RINSE]: 'rinse',
    [KEY_SPIN]: 'spin',
    [KEY_PRE_WASH]: 'pre-wash',
    [KEY_TURBO_WASH]: 'TurboWash',
    [KEY_STEAM]: 'steam',
}

export function controlCommand(pairs: [number, number][]): Buffer {
    return Buffer.from([...CMD_PREFIX, pairs.length, ...pairs.flat()])
}

// Off, Standby, Paused, Starting, Rinsing, Spinning and End were seen on this washer. The remaining codes
// are carried over from WTL_FXU_BDV_NA_01, which shares this record.
const STATUS = Enum.of({
    Off: 0x00,
    Standby: 0x01,
    Paused: 0x02,
    Detecting: 0x03,
    Delayed: 0x07,
    Soaking: 0x08,
    'Pre-wash': 0x09,
    Washing: 0x0b,
    Rinsing: 0x0c,
    'Rinse hold': 0x0d,
    Spinning: 0x0e,
    End: 0x10,
    Error: 0x16,
    Starting: 0x24,
})

// Each dial position and long-press course, named as printed on the panel. Spin Only (0x4e) was not
// selected during the capture; its code and name come from the modelJSON (SPIN_ONLY).
const COURSE = Enum.of({
    Bedding: 0x0d,
    Delicates: 0x16,
    'Heavy Duty': 0x23,
    Sanitary: 0x3c,
    Normal: 0x2e,
    'Speed Wash': 0x4a,
    'Spin Only': 0x4e,
    'Tub Clean': 0x55,
})

// Courses that can be loaded into the Downloaded dial position. Only Rinse+Spin has been seen.
const DOWNLOADED_COURSE = Enum.of({
    'Rinse + Spin': 0x37,
})

// 0 reads as "not applicable": Rinse+Spin and Steam clear both soil and temperature.
const SOIL = Enum.of({
    Light: 0x01,
    'Light-Normal': 0x02,
    Normal: 0x03,
    'Normal-Heavy': 0x04,
    Heavy: 0x05,
})

// Names are this model's modelJSON labels (WM_KEPLER_*), matching the panel's Cold...Hot scale:
// FL27_TEMP_TAPCOLD reads "Cold" and FL27_TEMP_COLD "Cool" on this washer.
const TEMP = Enum.of({
    Cold: 0x0d,
    Cool: 0x0e,
    Warm: 0x10,
    'Very Warm': 0x12,
    Hot: 0x13,
})

// Also from the modelJSON labels; SPIN_DRAIN_ONLY is the panel's No Spin.
const SPIN = Enum.of({
    'No Spin': 0x0c,
    Low: 0x0d,
    Medium: 0x0e,
    'Medium High': 0x0f,
    High: 0x10,
})

const SIGNAL = Enum.of({
    Off: 0x00,
    High: 0x04,
})

// ---- remote program ------------------------------------------------------------------------------
// Labels, not bare numbers (Home Assistant templates turn '+1' into 1) and not 'None' (read as unknown).
const EXTRA_RINSE = ['Normal', '+1 rinse', '+2 rinses', '+3 rinses']
const ALL_TEMPS = ['Cold', 'Cool', 'Warm', 'Very Warm', 'Hot']
const ALL_SOIL = ['Light', 'Light-Normal', 'Normal', 'Normal-Heavy', 'Heavy']
const SPIN_UP = ['Low', 'Medium', 'Medium High', 'High']
const SPIN_ALL = ['No Spin', ...SPIN_UP]

type Switches = Partial<Record<'turbo_wash' | 'steam' | 'pre_wash', boolean>>

function course(
    temp: [string[], string] | null,
    spin: [string[], string],
    soil: [string[], string] | null,
    rinse: string[],
    switches: Switches,
    locked: Switches = {},
): CourseSpec {
    return {
        selects: {
            temp: temp ? { options: temp[0], default: temp[1] } : { options: [], default: '' },
            spin: { options: spin[0], default: spin[1] },
            soil: soil ? { options: soil[0], default: soil[1] } : { options: [], default: '' },
            extra_rinse: { options: rinse, default: 'Normal' },
        },
        switches: switches as Record<string, boolean>,
        locked: locked as Record<string, boolean>,
    }
}

// Per course: what the panel lets you change, from walking every course's buttons on the real washer;
// defaults from the modelJSON. Turning Steam on clears temperature and soil (see PROGRAM_RULES).
const PROGRAM_COURSES: Record<string, CourseSpec> = {
    Normal: course(
        [ALL_TEMPS, 'Warm'],
        [SPIN_UP, 'Medium High'],
        [ALL_SOIL, 'Normal'],
        EXTRA_RINSE,
        { steam: false, pre_wash: false },
        { turbo_wash: true },
    ),
    'Heavy Duty': course(
        [ALL_TEMPS, 'Warm'],
        [SPIN_UP, 'High'],
        [ALL_SOIL, 'Heavy'],
        EXTRA_RINSE,
        { steam: false, pre_wash: false },
        { turbo_wash: true },
    ),
    Bedding: course(
        [ALL_TEMPS.slice(0, 4), 'Warm'],
        [SPIN_ALL.slice(0, 3), 'Medium'],
        [ALL_SOIL, 'Normal'],
        EXTRA_RINSE,
        { turbo_wash: false, steam: false, pre_wash: false },
    ),
    'Speed Wash': course([ALL_TEMPS.slice(0, 4), 'Very Warm'], [SPIN_ALL, 'High'], [ALL_SOIL, 'Light'], EXTRA_RINSE, {
        turbo_wash: false,
    }),
    Delicates: course(
        [ALL_TEMPS.slice(0, 3), 'Cool'],
        [SPIN_ALL.slice(0, 3), 'Medium'],
        [ALL_SOIL, 'Normal'],
        EXTRA_RINSE,
        { pre_wash: false },
    ),
    Sanitary: course([['Hot'], 'Hot'], [SPIN_ALL, 'Medium High'], [ALL_SOIL, 'Normal'], EXTRA_RINSE.slice(0, 3), {
        turbo_wash: false,
        steam: false,
        pre_wash: false,
    }),
    'Tub Clean': course(null, [['Medium'], 'Medium'], null, ['Normal'], {}, { steam: true }),
    'Spin Only': course(null, [['Medium High'], 'Medium High'], null, ['Normal'], {}),
    // the Downloaded dial position runs whatever course was downloaded into it (Rinse + Spin on the
    // test washer); only its spin can be changed
    Downloaded: { selects: { spin: { options: SPIN_ALL, default: 'Medium High' } }, switches: {} },
}

const PROGRAM_RULES = [{ field: 'steam', value: 'ON', clears: ['temp', 'soil'] }]

const PROGRAM_FIELDS: ProgramField[] = [
    { key: 'course', name: 'course', icon: 'mdi:tshirt-crew', kind: 'select' },
    { key: 'temp', name: 'temperature', icon: 'mdi:thermometer', kind: 'select' },
    { key: 'spin', name: 'spin', icon: 'mdi:rotate-right', kind: 'select' },
    { key: 'soil', name: 'soil level', icon: 'mdi:liquid-spot', kind: 'select' },
    { key: 'extra_rinse', name: 'extra rinse', icon: 'mdi:water-plus', kind: 'select' },
    { key: 'turbo_wash', name: 'TurboWash', icon: 'mdi:fast-forward', kind: 'switch' },
    { key: 'steam', name: 'Steam', icon: 'mdi:kettle-steam', kind: 'switch' },
    { key: 'pre_wash', name: 'Pre-wash', icon: 'mdi:water-sync', kind: 'switch' },
]

export function startCommand(values: Record<string, string>): Buffer {
    const pairs: [number, number][] = []
    if (values.course === 'Downloaded') {
        pairs.push([KEY_COURSE, COURSE_DOWNLOADED])
        const spin = SPIN.unmap(values.spin)
        if (spin !== undefined) pairs.push([KEY_SPIN, spin])
    } else {
        pairs.push([KEY_COURSE, COURSE.unmap(values.course) ?? 0])
        // settings the course does not have are left out, see above
        const temp = TEMP.unmap(values.temp)
        if (temp !== undefined) pairs.push([KEY_TEMP, temp])
        const spin = SPIN.unmap(values.spin)
        if (spin !== undefined) pairs.push([KEY_SPIN, spin])
        const soil = SOIL.unmap(values.soil)
        if (soil !== undefined) pairs.push([KEY_SOIL, soil])
        pairs.push(
            [KEY_RINSE, EXTRA_RINSE_NONE + Math.max(0, EXTRA_RINSE.indexOf(values.extra_rinse))],
            [KEY_STEAM, values.steam === 'ON' ? 1 : 0],
            [KEY_PRE_WASH, values.pre_wash === 'ON' ? 1 : 0],
            [KEY_TURBO_WASH, values.turbo_wash === 'ON' ? 1 : 0],
        )
    }
    return controlCommand([...pairs, [KEY_CONTROL, CONTROL_START]])
}

export default class Device extends AABBDevice {
    program = new Program(PROGRAM_COURSES, PROGRAM_FIELDS, PROGRAM_RULES)
    private baseConfig?: DeviceDiscovery
    private programOptions: string | undefined

    constructor(HA: Connection, thinq: Thinq2Device, meta: Metadata) {
        super(HA, thinq, true)
        this.setConfig(
            allowExtendedType({
                ...HADevice.config(meta, { name: 'LG Washer' }),
                components: {
                    power: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-power',
                        state_topic: '$this/power',
                        name: 'Power',
                        icon: 'mdi:washing-machine',
                        device_class: 'running',
                    },
                    status: {
                        platform: 'sensor',
                        unique_id: '$deviceid-status',
                        state_topic: '$this/status',
                        name: 'Status',
                        icon: 'mdi:state-machine',
                        device_class: 'enum',
                        options: STATUS.options,
                    },
                    wash_completed: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-wash_completed',
                        state_topic: '$this/wash_completed',
                        name: 'Wash completed',
                        icon: 'mdi:check-circle',
                    },
                    course: {
                        platform: 'sensor',
                        unique_id: '$deviceid-course',
                        state_topic: '$this/course',
                        name: 'Course',
                        icon: 'mdi:pin-outline',
                    },
                    remaining_time: {
                        platform: 'sensor',
                        unique_id: '$deviceid-remaining_time',
                        state_topic: '$this/remaining_time',
                        name: 'Remaining time',
                        icon: 'mdi:timer-outline',
                        device_class: 'duration',
                        unit_of_measurement: 'min',
                    },
                    initial_time: {
                        platform: 'sensor',
                        unique_id: '$deviceid-initial_time',
                        state_topic: '$this/initial_time',
                        name: 'Initial time',
                        icon: 'mdi:timer-sand',
                        device_class: 'duration',
                        unit_of_measurement: 'min',
                    },
                    soil: {
                        platform: 'sensor',
                        unique_id: '$deviceid-soil',
                        state_topic: '$this/soil',
                        name: 'Soil level',
                        icon: 'mdi:liquid-spot',
                        device_class: 'enum',
                        options: SOIL.options,
                    },
                    temp: {
                        platform: 'sensor',
                        unique_id: '$deviceid-temp',
                        state_topic: '$this/temp',
                        name: 'Temperature',
                        icon: 'mdi:thermometer',
                        device_class: 'enum',
                        options: TEMP.options,
                    },
                    spin: {
                        platform: 'sensor',
                        unique_id: '$deviceid-spin',
                        state_topic: '$this/spin',
                        name: 'Spin',
                        icon: 'mdi:autorenew',
                        device_class: 'enum',
                        options: SPIN.options,
                    },
                    rinse_count: {
                        platform: 'sensor',
                        unique_id: '$deviceid-rinse_count',
                        state_topic: '$this/rinse_count',
                        name: 'Rinses',
                        icon: 'mdi:water-sync',
                        state_class: 'measurement',
                    },
                    extra_rinse: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-extra_rinse',
                        state_topic: '$this/extra_rinse',
                        name: 'Extra rinse',
                        icon: 'mdi:water-plus',
                    },
                    extra_rinse_count: {
                        platform: 'sensor',
                        unique_id: '$deviceid-extra_rinse_count',
                        state_topic: '$this/extra_rinse_count',
                        name: 'Extra rinse count',
                        icon: 'mdi:water-plus',
                        state_class: 'measurement',
                    },
                    turbo_wash: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-turbo_wash',
                        state_topic: '$this/turbo_wash',
                        name: 'TurboWash',
                        icon: 'mdi:fast-forward',
                    },
                    pre_wash: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-pre_wash',
                        state_topic: '$this/pre_wash',
                        name: 'Pre-wash',
                        icon: 'mdi:water-sync',
                    },
                    steam: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-steam',
                        state_topic: '$this/steam',
                        name: 'Steam',
                        icon: 'mdi:kettle-steam',
                    },
                    remote_start: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-remote_start',
                        state_topic: '$this/remote_start',
                        name: 'Remote start',
                        icon: 'mdi:remote',
                    },
                    child_lock: {
                        platform: 'binary_sensor',
                        unique_id: '$deviceid-child_lock',
                        state_topic: '$this/child_lock',
                        name: 'Control lock',
                        icon: 'mdi:lock-outline',
                    },
                    signal: {
                        platform: 'sensor',
                        unique_id: '$deviceid-signal',
                        state_topic: '$this/signal',
                        name: 'Signal',
                        icon: 'mdi:bell-outline',
                        device_class: 'enum',
                        options: SIGNAL.options,
                        entity_category: 'diagnostic',
                    },
                    load_level: {
                        platform: 'sensor',
                        unique_id: '$deviceid-load_level',
                        state_topic: '$this/load_level',
                        name: 'Load level',
                        icon: 'mdi:weight',
                        state_class: 'measurement',
                        entity_category: 'diagnostic',
                    },
                    energy: {
                        platform: 'sensor',
                        unique_id: '$deviceid-energy',
                        state_topic: '$this/energy',
                        name: 'Energy',
                        device_class: 'energy',
                        state_class: 'total_increasing',
                        unit_of_measurement: 'Wh',
                        icon: 'mdi:lightning-bolt',
                    },
                    tub_clean_count: {
                        platform: 'sensor',
                        unique_id: '$deviceid-tub_clean_count',
                        state_topic: '$this/tub_clean_count',
                        name: 'Washes since Tub Clean',
                        icon: 'mdi:counter',
                        entity_category: 'diagnostic',
                    },
                },
            }),
        )
    }

    // Captures the discovery config so the program entities can be added and republished with it.
    setConfig(config: DeviceDiscovery) {
        this.baseConfig = config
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
            else this.HA.publishProperty(this.id, prop, this.program.values[field] || '—')
        } else if (prop === 'run_programme' && value === 'PRESS') {
            this.publishProperty('command_result', `Start sent: ${this.programSummary()}`)
            this.send(startCommand(this.program.values))
            this.program.edited = false
        } else if (prop === 'pause' && value === 'PRESS') {
            this.publishProperty('command_result', 'Pause sent')
            this.send(controlCommand([[KEY_CONTROL, CONTROL_PAUSE]]))
        } else if (prop === 'power_off' && value === 'PRESS') {
            this.publishProperty('command_result', 'Power off sent')
            this.send(controlCommand([[KEY_POWER, 0x00]]))
        }
    }

    private programSummary() {
        const v = this.program.values
        return [v.course, v.temp, v.spin, v.soil].filter((x) => x).join(' · ')
    }

    processAABB(buf: Buffer) {
        if (buf[0] === CLASS_BYTE && buf[1] === RESPONSE_TYPE) return this.processResponse(buf)
        this.processCommonStatus(buf, CLASS_BYTE, STATUS_LENGTH, this.processStatus)
    }

    // E6: 33 E6 00 02 01 FF <n>, then <key, return code> for each key of the command it answers.
    private processResponse(buf: Buffer) {
        const n = buf[6]
        if (buf.length < 7 + 2 * n) return
        const refused: string[] = []
        for (let i = 0; i < n; i++) {
            const key = buf[7 + 2 * i]
            const code = buf[8 + 2 * i]
            if (!RESULT_OK.includes(code)) refused.push(`${KEY_NAMES[key] ?? key} (${code})`)
        }
        this.publishProperty('command_result', refused.length ? `Refused: ${refused.join(', ')}` : 'Accepted')
    }

    private processStatus(status: Buffer) {
        const rec = status.subarray(1)
        if (rec[0] !== RECORD_MARKER) return

        const state = rec[STATE_OFFSET]
        const isOff = state === STATE_OFF
        const isEnd = state === STATE_END
        // Both timers park on stale values once there is no cycle in flight.
        const idle = isOff || isEnd

        this.publishProperty('power', isOff ? 'OFF' : 'ON')
        this.publishProperty('status', STATUS.map(state))

        const course = rec[COURSE_OFFSET]
        this.publishProperty(
            'course',
            course === COURSE_DOWNLOADED ? DOWNLOADED_COURSE.map(rec[DOWNLOADED_COURSE_OFFSET]) : COURSE.map(course),
        )
        this.publishProperty('remaining_time', idle ? 0 : rec.readUInt16BE(REMAINING_TIME_OFFSET))
        this.publishProperty('initial_time', idle ? 0 : rec.readUInt16BE(INITIAL_TIME_OFFSET))
        this.publishProperty('soil', SOIL.map(rec[SOIL_OFFSET]))
        this.publishProperty('temp', TEMP.map(rec[TEMP_OFFSET]))
        this.publishProperty('spin', SPIN.map(rec[SPIN_OFFSET]))
        this.publishProperty('rinse_count', rec[RINSE_COUNT_OFFSET])
        this.publishProperty('energy', rec.readUInt16BE(ENERGY_OFFSET))

        const extraRinse = rec[EXTRA_RINSE_OFFSET]
        this.publishProperty('extra_rinse_count', extraRinse >= EXTRA_RINSE_NONE ? extraRinse - EXTRA_RINSE_NONE : 0)
        this.publishProperty('extra_rinse', (rec[OPT4_OFFSET] & OPT4_EXTRA_RINSE) !== 0 ? 'ON' : 'OFF')

        this.publishProperty('turbo_wash', (rec[OPT1_OFFSET] & OPT1_TURBO_WASH) !== 0 ? 'ON' : 'OFF')
        this.publishProperty('pre_wash', (rec[OPT1_OFFSET] & OPT1_PRE_WASH) !== 0 ? 'ON' : 'OFF')
        this.publishProperty('steam', (rec[OPT2_OFFSET] & OPT2_STEAM) !== 0 ? 'ON' : 'OFF')
        this.publishProperty('remote_start', (rec[OPT3_OFFSET] & OPT3_REMOTE_START) !== 0 ? 'ON' : 'OFF')
        this.publishProperty('child_lock', (rec[OPT3_OFFSET] & OPT3_CHILD_LOCK) !== 0 ? 'ON' : 'OFF')
        this.publishProperty('signal', SIGNAL.map(rec[SIGNAL_OFFSET]))
        this.publishProperty('load_level', rec[LOAD_LEVEL_OFFSET])
        this.publishProperty('tub_clean_count', rec[TCL_COUNT_OFFSET])

        if (isOff) this.program.deviceOff()
        if (!isOff) {
            const changed = this.program.followDevice({
                course: course === COURSE_DOWNLOADED ? 'Downloaded' : COURSE.map(course),
                temp: TEMP.map(rec[TEMP_OFFSET]),
                spin: SPIN.map(rec[SPIN_OFFSET]),
                soil: SOIL.map(rec[SOIL_OFFSET]),
                extra_rinse: EXTRA_RINSE[extraRinse - EXTRA_RINSE_NONE],
                turbo_wash: (rec[OPT1_OFFSET] & OPT1_TURBO_WASH) !== 0 ? 'ON' : 'OFF',
                steam: (rec[OPT2_OFFSET] & OPT2_STEAM) !== 0 ? 'ON' : 'OFF',
                pre_wash: (rec[OPT1_OFFSET] & OPT1_PRE_WASH) !== 0 ? 'ON' : 'OFF',
            })
            if (changed) this.publishProgram()
        }

        // Keep completion latched through the automatic power-off that follows End; any other
        // non-Off state clears it.
        if (isEnd) this.publishProperty('wash_completed', 'ON')
        else if (!isOff || !this.publishCache.has('wash_completed')) this.publishProperty('wash_completed', 'OFF')

        // Not published:
        //   * door position and door lock — opening the door produces no frame, and no lock bit separate
        //     from remote_start could be isolated.
        //   * rec[20] (error) — no fault occurred during the capture.
        //   * Drum Light (rec[38] 0x40) and the AI indicator (rec[41] 0x01), which are panel lights.
    }
}
