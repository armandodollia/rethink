import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import DUT, { startCommand } from '@/cloud/devices/W3S1CVK2EVS_D_US'
import AABBDevice from '@/cloud/devices/aabb_device'
import type { Metadata } from '@/cloud/thinq'
import { MockHAConnection, MockThinq2Device, buf } from '@/tests/helpers/mocks'

const DEVICE_ID = 'test-id'
const META: Metadata = { modelId: 'W3S1CVK2EVS_D_US', modelName: 'W3S1CVK2EVS_D_US', swVersion: '0.0.0' }

// The start the ThinQ cloud sent for a 20-minute Ultra Low Time Dry that the dryer then ran.
const CLOUD_START_TIME_DRY_20 = 'aa1bf02612000001000001004100120000000000000000000017bb'

// Captured status frames (see W3S1CVK2EVS_D_US.test.ts)
const NORMAL = buf(
    'AA4234EC001C01000100010000000000040000004028020000000000006900000000001C01003B003B03000504000400000040280300000000000069000000002CBB',
)
const HEAVY_DUTY = buf(
    'AA4234EC001C01003B003B0300050400040000004028030000000000006900000000001C01003600360100030500040000004028020000000000006900000000B9BB',
)

function makeDevice() {
    const ha = new MockHAConnection()
    const thinq = new MockThinq2Device(DEVICE_ID, META)
    const dev = new DUT(ha.asConnection(), thinq, META)
    return { ha, thinq, dev }
}

describe('W3S1CVK2EVS_D_US remote program', () => {
    test('the start command matches the start the dryer accepted', () => {
        const frame = AABBDevice.frame(
            startCommand({
                course: 'Time Dry',
                temp: 'Ultra Low',
                time_dry: '20 min',
                dry_level: '',
                wrinkle_care: 'OFF',
                reduce_static: 'OFF',
                steam: 'OFF',
                energy_saver: 'OFF',
            }),
        )
        assert.equal(frame.toString('hex'), CLOUD_START_TIME_DRY_20)
    })

    test('the program follows the panel and applies course defaults', () => {
        const { ha, thinq, dev } = makeDevice()
        thinq.emit('data', NORMAL)
        let p = ha.devices[DEVICE_ID].properties
        assert.equal(p.set_course, 'Normal')
        assert.equal(p.set_dry_level, 'Very')
        assert.equal(p.set_temp, 'Mid High')

        dev.setProperty('set_course', 'Time Dry')
        p = ha.devices[DEVICE_ID].properties
        assert.equal(p.set_time_dry, '40 min')
        assert.equal(p.set_temp, 'High')
        assert.equal(p.set_dry_level, '—')

        // an edit survives further reports of the same course, a dial change replaces it
        thinq.emit('data', NORMAL)
        assert.equal(ha.devices[DEVICE_ID].properties.set_course, 'Time Dry')
        thinq.emit('data', HEAVY_DUTY)
        assert.equal(ha.devices[DEVICE_ID].properties.set_course, 'Heavy Duty')
    })

    test('Energy Saver is offered on every course, items only on Steam Fresh', () => {
        const { ha, thinq, dev } = makeDevice()
        thinq.emit('data', NORMAL)
        dev.setProperty('set_course', 'Time Dry')
        dev.setProperty('set_energy_saver', 'ON')
        let p = ha.devices[DEVICE_ID].properties
        assert.equal(p.set_energy_saver, 'ON')
        assert.equal(p.set_load_items, '\u2014')

        dev.setProperty('set_course', 'Steam Fresh')
        p = ha.devices[DEVICE_ID].properties
        assert.equal(p.set_load_items, '2 items')
        dev.setProperty('set_load_items', '3 items')
        dev.setProperty('set_energy_saver', 'ON')

        // the start that ran on the real dryer: Steam Fresh, Mid High, 3 items, Energy Saver
        thinq.outbox = []
        dev.setProperty('run_programme', 'PRESS')
        assert.equal(thinq.outbox[0].toString('hex').slice(4, -4), 'f026150000040000000043001500000000000300000000')
    })

    test('options and per-course limits', () => {
        const { ha, thinq, dev } = makeDevice()
        thinq.emit('data', NORMAL)
        dev.setProperty('set_course', 'Small Load')
        const dry = ha.devices[DEVICE_ID].config!.components.set_dry_level as unknown as { options: string[] }
        assert.deepEqual(dry.options, ['Normal', 'More', 'Very'])
        dev.setProperty('set_dry_level', 'Damp')
        assert.equal(ha.devices[DEVICE_ID].properties.set_dry_level, 'Normal')
        dev.setProperty('set_wrinkle_care', 'ON')
        dev.setProperty('set_steam', 'ON')

        thinq.outbox = []
        dev.setProperty('run_programme', 'PRESS')
        dev.setProperty('pause', 'PRESS')
        dev.setProperty('power_off', 'PRESS')
        assert.deepEqual(
            thinq.outbox.map((b) => b.toString('hex').slice(4, -4)),
            ['f026090000050000001045000900000000030000000000', 'f024040100', 'f024010100'],
        )
    })
})
