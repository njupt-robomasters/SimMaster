using SimMaster.Mcu;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class LauncherTests
{
    private static readonly LauncherBinding Feed = new("left", "right", "feed", .03, 8);
    private readonly Launcher launcher = new(Feed);

    private int Move(double teeth, bool powered = true, bool allowCoast = false, double speed = 600) =>
        launcher.Advance(speed, -speed, teeth * Math.Tau / Feed.ShotsPerRev, powered, .001, allowCoast);

    [Theory]
    [InlineData(0)]
    [InlineData(1)]
    [InlineData(2)]
    public void BacklashCannotFeedAPreviouslyEmptiedPocket(int initialShots)
    {
        Assert.Equal(initialShots, Move(initialShots));
        for (int cycle = 0; cycle < 40; cycle++)
        {
            Assert.Equal(0, Move(-.5));
            Assert.Equal(0, Move(1));
            Assert.Equal(0, Move(-.5));
        }
        Assert.Equal(0, Move(-1));
        Assert.Equal(0, Move(1));
        Assert.Equal(1, Move(1));
        Assert.Equal(initialShots + 1, launcher.Shots);
    }

    [Fact]
    public void ContinuousFeedAndMultiPocketStepRetainFractionalTravel()
    {
        for (int step = 0; step < 400; step++)
            Assert.Equal(step % 4 == 3 ? 1 : 0, Move(.25));
        Assert.Equal(3, Move(3.5));
        Assert.Equal(1, Move(.5));
        Assert.Equal(104, launcher.Shots);
    }

    [Theory]
    [InlineData(false, false, 600)]
    [InlineData(false, true, 20)]
    [InlineData(true, false, 10)]
    public void DisarmedOrStalledWheelsClearTravelInEitherDirection(bool power, bool coast, int speed)
    {
        Assert.Equal(0, Move(.5));
        Assert.Equal(0, Move(2, power, coast, speed));
        Assert.Equal(0, Move(.5));
        Assert.Equal(0, Move(-3));
        Assert.Equal(0, Move(0, power, coast, speed));
        Assert.Equal(1, Move(1));
    }

    [Fact]
    public void PoweredDownCoastingCanFinishTheCurrentPocket()
    {
        Assert.Equal(0, Move(.5));
        Assert.Equal(1, Move(.5, powered: false, allowCoast: true));
    }

    [Fact]
    public void ANewLauncherStartsAtItsOwnReference()
    {
        Assert.Equal(0, Move(.5));
        var restarted = new Launcher(Feed);
        Assert.Equal(0, restarted.Advance(600, -600, .5 * Math.Tau / Feed.ShotsPerRev, true, .001));
        Assert.Equal(0, restarted.Shots);
    }
}
