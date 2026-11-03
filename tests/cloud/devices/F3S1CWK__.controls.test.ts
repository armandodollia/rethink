import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import DUT, { startCommand } from '@/cloud/devices/F3S1CWK__'
import AABBDevice from '@/cloud/devices/aabb_device'
import type { Metadata } from '@/cloud/thinq'
import { MockHAConnection, MockThinq2Device, buf } from '@/tests/helpers/mocks'

const DEVICE_ID = 'test-id'
const META: Metadata = { modelId: 'F3S1CWK__', modelName: 'F3S1CWK__', swVersion: '0.0.0' }

// Captured status frames (see F3S1CWK__.test.ts)
const NORMAL = buf(
    'AA6033EC002B0000000E000000000000000000000000000000000001009000000000200400000000000004400000000000002B00050E0F0F2E0000000000000000870087000000000100900000000220040000000020000440004002000005BB',
)
const BEDDING = buf(
    'AA6033EC002B0005100E102300000000000000008200820000000001009000000001200400000000200004400000000000002B0003100E0E0D00000000000000003C003C0000000001009007000002200400000000000004400000000000FCBB',
)

// Captured from the ThinQ cloud (vtCtrl with a Heavy Duty program and START) while bridged.
const CLOUD_START_HEAVY_DUTY = 'aa1df0e5000201ff090a231f12210f1e03200e3e0034003501030165bb'

// Rinse + Spin stored in the Downloaded position (see F3S1CWK__.test.ts)
const DOWNLOADED = buf(
    'AA6033EC002B00030E0E0E1600000000000000002D002D0000000001009007000002200400000000000004400000000000002B00000E0E0FFF00000000000000001200120000003701009007000001200400000000000004400000000000F1BB',
)

function makeDevice() {
    const ha = new MockHAConnection()
    const thinq = new MockThinq2Device(DEVICE_ID, META)
    const dev = new DUT(ha.asConnection(), thinq, META)
    return { ha, thinq, dev }
}

describe('F3S1CWK__ remote program', () => {
    test('the start command matches the bytes the ThinQ cloud sends', () => {
        const frame = AABBDevice.frame(
            startCommand({
                course: 'Heavy Duty',
                temp: 'Very Warm',
                spin: 'Medium High',
                soil: 'Normal',
                extra_rinse: 'Normal',
                steam: 'OFF',
                pre_wash: 'OFF',
                turbo_wash: 'ON',
            }),
        )
        assert.equal(frame.toString('hex'), CLOUD_START_HEAVY_DUTY)
    })

    test('the program follows the panel until edited, and a dial change takes over again', () => {
        const { ha, thinq, dev } = makeDevice()
        thinq.emit('data', NORMAL)
        let p = ha.devices[DEVICE_ID].properties
        assert.equal(p.set_course, 'Normal')
        assert.equal(p.set_temp, 'Cool')
        assert.equal(p.set_soil, 'Heavy')
        assert.equal(p.set_turbo_wash, 'ON')

        dev.setProperty('set_temp', 'Hot')
        assert.equal(ha.devices[DEVICE_ID].properties.set_temp, 'Hot')
        thinq.emit('data', NORMAL)
        assert.equal(ha.devices[DEVICE_ID].properties.set_temp, 'Hot')

        thinq.emit('data', BEDDING)
        p = ha.devices[DEVICE_ID].properties
        assert.equal(p.set_course, 'Bedding')
        assert.equal(p.set_temp, 'Warm')
    })

    test('a program prepared while the washer was off survives switching it on', () => {
        const { ha, thinq, dev } = makeDevice()
        dev.setProperty('set_course', 'Delicates')
        thinq.emit('data', NORMAL)
        assert.equal(ha.devices[DEVICE_ID].properties.set_course, 'Delicates')
        thinq.emit('data', BEDDING)
        assert.equal(ha.devices[DEVICE_ID].properties.set_course, 'Bedding')
    })

    test('choosing a course applies its defaults and limits the selects', () => {
        const { ha, thinq, dev } = makeDevice()
        thinq.emit('data', NORMAL)
        dev.setProperty('set_course', 'Delicates')
        const p = ha.devices[DEVICE_ID].properties
        assert.equal(p.set_temp, 'Cool')
        assert.equal(p.set_spin, 'Medium')
        assert.equal(p.set_turbo_wash, 'OFF')

        const temp = ha.devices[DEVICE_ID].config!.components.set_temp as unknown as { options: string[] }
        assert.deepEqual(temp.options, ['Cold', 'Cool', 'Warm'])

        dev.setProperty('set_temp', 'Hot')
        assert.equal(ha.devices[DEVICE_ID].properties.set_temp, 'Cool')
    })

    test('start, pause and power off send their commands', () => {
        const { thinq, dev } = makeDevice()
        thinq.emit('data', NORMAL)
        thinq.outbox = []
        dev.setProperty('set_course', 'Tub Clean')
        dev.setProperty('run_programme', 'PRESS')
        dev.setProperty('pause', 'PRESS')
        dev.setProperty('power_off', 'PRESS')
        assert.deepEqual(
            thinq.outbox.map((b) => b.toString('hex').slice(4, -4)),
            ['f0e5000201ff070a55210e200e3e01340035000301', 'f0e5000201ff010302', 'f0e5000201ff010200'],
        )
    })

    // The real washer, armed: a Spin Only start that still carried temperature and soil was refused,
    // and the same start without them ran.
    test('settings a course does not have are left out of the start', () => {
        const frame = startCommand({
            course: 'Spin Only',
            temp: '\u2014',
            spin: 'Medium High',
            soil: '\u2014',
            extra_rinse: 'Normal',
            steam: 'OFF',
            pre_wash: 'OFF',
            turbo_wash: 'OFF',
        })
        assert.equal(frame.toString('hex'), 'f0e5000201ff070a4e210f200e3e0034003500' + '0301')
    })

    // From walking every course's buttons on the real washer.
    test('per-course options follow the panel', () => {
        const { ha, thinq, dev } = makeDevice()
        thinq.emit('data', NORMAL)
        const props = () => ha.devices[DEVICE_ID].properties
        const options = (f: string) =>
            (ha.devices[DEVICE_ID].config!.components[`set_${f}`] as unknown as { options: string[] }).options

        // Normal: TurboWash is fixed on, so it is sent but not offered
        dev.setProperty('set_course', 'Normal')
        assert.equal(props().set_turbo_wash, 'ON')
        assert.equal(props().set_turbo_wash_available, 'OFF')
        assert.equal(props().set_steam_available, 'ON')
        dev.setProperty('set_turbo_wash', 'OFF')
        assert.equal(props().set_turbo_wash, 'ON')

        // Steam takes over temperature and soil, which come back when it is turned off
        dev.setProperty('set_steam', 'ON')
        assert.equal(props().set_temp, '—')
        assert.equal(props().set_soil, '—')
        assert.deepEqual(options('temp'), ['—'])
        thinq.outbox = []
        dev.setProperty('run_programme', 'PRESS')
        assert.equal(thinq.outbox[0].toString('hex').slice(4, -4), 'f0e5000201ff070a2e210f200e3e0134003501' + '0301')
        dev.setProperty('set_steam', 'OFF')
        assert.equal(props().set_temp, 'Warm')
        assert.equal(props().set_soil, 'Normal')
        assert.equal(options('temp').length, 5)

        dev.setProperty('set_course', 'Speed Wash')
        assert.equal(props().set_steam_available, 'OFF')
        assert.equal(props().set_pre_wash_available, 'OFF')
        assert.equal(props().set_turbo_wash_available, 'ON')

        dev.setProperty('set_course', 'Sanitary')
        assert.deepEqual(options('extra_rinse'), ['Normal', '+1 rinse', '+2 rinses'])

        dev.setProperty('set_course', 'Tub Clean')
        for (const f of ['turbo_wash', 'steam', 'pre_wash']) assert.equal(props()[`set_${f}_available`], 'OFF')
    })

    test('the program follows the dial to the Downloaded position', () => {
        const { ha, thinq } = makeDevice()
        thinq.emit('data', NORMAL)
        thinq.emit('data', DOWNLOADED)
        assert.equal(ha.devices[DEVICE_ID].properties.set_course, 'Downloaded')
    })

    test('Downloaded sends its spin', () => {
        const { thinq, dev } = makeDevice()
        thinq.emit('data', NORMAL)
        dev.setProperty('set_course', 'Downloaded')
        dev.setProperty('set_spin', 'Low')
        thinq.outbox = []
        dev.setProperty('run_programme', 'PRESS')
        assert.equal(thinq.outbox[0].toString('hex').slice(4, -4), 'f0e5000201ff030aff210d0301')
    })
})
