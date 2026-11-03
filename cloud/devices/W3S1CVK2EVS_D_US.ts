import { type ComponentInfo, type DeviceDiscovery } from '../homeassistant'
import { allowExtendedType } from '@/util/casting'
import RV13D5JSD_D_US from './RV13D5JSD_D_US'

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
type ButtonInfo = ComponentInfo & { command_topic: string; icon: string; [key: string]: unknown }

export default class Device extends RV13D5JSD_D_US {
    protected classByte = CLASS_BYTE
    protected statusLength = STATUS_LENGTH
    protected marker = MARKER

    // The parent's constructor publishes its discovery config through here, so adjusting it in this
    // override means Home Assistant never sees the RV13D5JSD-only entities.
    setConfig(config: DeviceDiscovery) {
        const components = { ...config.components }
        delete components.damp_dry_signal
        components.pause = allowExtendedType<ComponentInfo, ButtonInfo>({
            platform: 'button',
            unique_id: '$deviceid-pause',
            command_topic: '$this/pause/set',
            payload_press: 'PRESS',
            name: 'Pause',
            icon: 'mdi:pause',
            availability: [{ topic: '$this/power', payload_available: 'ON', payload_not_available: 'OFF' }],
        })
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
        super.setConfig({ ...config, components })
    }

    setProperty(prop: string, mqttValue: string) {
        if (prop === 'pause' && mqttValue === 'PRESS') this.send(Buffer.from('F024040100', 'hex'))
        else super.setProperty(prop, mqttValue)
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
    }
}
