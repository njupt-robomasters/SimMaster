using Antmicro.Renode.Core;
using Antmicro.Renode.Peripherals.Bus;

namespace Antmicro.Renode.Peripherals.Timers;

// TIM3_CH4 (heater) and TIM12_CH2 (buzzer) have no pin consumer on this
// board. Keep their programmed PWM registers but avoid scheduling every edge.
[AllowedTranslations(AllowedTranslation.ByteToDoubleWord | AllowedTranslation.WordToDoubleWord)]
public sealed class H723PwmTimer : STM32_Timer, IDoubleWordPeripheral
{
    private const long Cr1 = 0x00, Smcr = 0x08, Dier = 0x0c, Status = 0x10;
    private const long Ccmr1 = 0x18, Ccmr2 = 0x1c, Ccer = 0x20, Counter = 0x24;
    private readonly uint outputEnable;
    private readonly long modeRegister;
    private bool pwmOnly;

    public H723PwmTimer(IMachine machine, ulong frequency, uint initialLimit, int channel)
        : base(machine, frequency, initialLimit)
    {
        outputEnable = 1u << (4 * (channel - 1));
        modeRegister = channel == 2 ? Ccmr1 : Ccmr2;
    }

    public override void Reset()
    {
        pwmOnly = false;
        base.Reset();
    }

    public new uint ReadDoubleWord(long offset)
    {
        if (pwmOnly && offset == Cr1) return base.ReadDoubleWord(Cr1) | 1;
        if (pwmOnly && offset is Counter or Status) ResumeCounter();
        return base.ReadDoubleWord(offset);
    }

    public new void WriteDoubleWord(long offset, uint value)
    {
        if (offset == Cr1)
        {
            // Both channels occupy the upper byte of their CCMR (PWM1, output).
            pwmOnly = (value & 0x7f) == 1 && base.ReadDoubleWord(Dier) == 0 && base.ReadDoubleWord(Smcr) == 0
                && base.ReadDoubleWord(Ccer) == outputEnable && (base.ReadDoubleWord(modeRegister) & 0x7300) == 0x6000;
            if (pwmOnly) value &= ~1u;
        }
        else if (pwmOnly && offset is Dier or Smcr or Ccer or Ccmr1 or Ccmr2 or Counter)
        {
            ResumeCounter();
        }
        base.WriteDoubleWord(offset, value);
    }

    private void ResumeCounter()
    {
        pwmOnly = false;
        base.WriteDoubleWord(Cr1, base.ReadDoubleWord(Cr1) | 1);
    }
}
