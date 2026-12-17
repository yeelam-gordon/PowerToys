// Copyright (c) Microsoft Corporation
// The Microsoft Corporation licenses this file to you under the MIT license.
// See the LICENSE file in the project root for more information.

using System.Reflection;
using Microsoft.VisualStudio.TestTools.UnitTesting;
using MouseWithoutBorders.Class;
using MouseWithoutBorders.Core;

namespace MouseWithoutBorders.UnitTests;

[TestClass]
[DoNotParallelize]
public sealed class SocketLifecycleTests
{
    private const string FirstPeer = "SYNTHETIC-A";
    private const string SecondPeer = "SYNTHETIC-B";
    private const ID FirstId = (ID)101;
    private const ID SecondId = (ID)202;
    private static readonly FieldInfo MachinePoolField =
        typeof(MachineStuff).GetField("_machinePool", BindingFlags.Static | BindingFlags.NonPublic)!;

    private SocketStuff? previousSockets;
    private MachinePool? previousPool;
    private MachinePool pool = null!;

    [TestInitialize]
    public void InitializePeerState()
    {
        previousSockets = Common.Sk;
        previousPool = (MachinePool?)MachinePoolField.GetValue(null);
        pool = new MachinePool();
        pool.Initialize(new[] { FirstPeer, SecondPeer });
        Assert.IsTrue(pool.TryUpdateMachineID(FirstPeer, FirstId, true));
        Assert.IsTrue(pool.TryUpdateMachineID(SecondPeer, SecondId, true));
        MachinePoolField.SetValue(null, pool);
        Common.Sk = new SocketStuff();
    }

    [TestCleanup]
    public void RestorePeerState()
    {
        Common.Sk = previousSockets;
        MachinePoolField.SetValue(null, previousPool);
    }

    [TestMethod]
    [DataRow((int)SocketStatus.Connecting)]
    [DataRow((int)SocketStatus.Handshaking)]
    [DataRow((int)SocketStatus.InvalidKey)]
    [DataRow((int)SocketStatus.Timeout)]
    [DataRow((int)SocketStatus.Error)]
    [DataRow((int)SocketStatus.ForceClosed)]
    [DataRow((int)SocketStatus.Connected)]
    public void ConnectionWithoutCompletedSetupDoesNotChangePeerLiveness(int status)
    {
        var owner = Common.Sk;
        var tcp = Register(owner, status: (SocketStatus)status);
        var before = Snapshot();

        // A missing backing socket exercises the real routine's early exit and finally path.
        // A routing ID or Connected status alone is not a completed setup.
        owner.MainTCPRoutine(tcp, FirstPeer, true);

        Assert.IsTrue(tcp.CleanupCompleted);
        Assert.IsNull(tcp.EstablishedPeer);
        Assert.IsEmpty(owner.TcpSockets);
        CollectionAssert.AreEqual(before, Snapshot());
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public void LastEstablishedConnectionRetainsExistingDisconnectGracePeriod(bool alreadyRemoved)
    {
        var owner = Common.Sk;
        var tcp = Establish(owner);
        var otherBefore = Find(SecondPeer);
        if (alreadyRemoved)
        {
            // The error handler normally removes the socket before its routine exits.
            Assert.IsTrue(owner.TcpSockets.Remove(tcp));
        }

        var before = Common.GetTick();
        owner.MainTCPRoutine(tcp, FirstPeer, true);
        var after = Common.GetTick();

        Assert.IsEmpty(owner.TcpSockets);
        var peer = Find(FirstPeer);
        Assert.AreEqual(FirstId, peer.Id);
        Assert.IsTrue(peer.Time >= before - MachineStuff.HEARTBEAT_TIMEOUT + 10000);
        Assert.IsTrue(peer.Time <= after - MachineStuff.HEARTBEAT_TIMEOUT + 10000);
        Assert.AreEqual(otherBefore, Find(SecondPeer));
    }

    [TestMethod]
    public void CleanupUsesFrozenPeerRatherThanLaterRoutingFields()
    {
        var owner = Common.Sk;
        var tcp = Establish(owner);
        var firstBefore = Find(FirstPeer);
        var secondBefore = Find(SecondPeer);
        tcp.MachineName = SecondPeer;
        tcp.MachineId = (uint)SecondId;
        Assert.IsFalse(owner.RecordEstablishedPeer(tcp, SecondPeer, SecondId));

        owner.CompleteTcpConnection(tcp);

        Assert.IsTrue(Find(FirstPeer).Time < firstBefore.Time);
        Assert.AreEqual(secondBefore, Find(SecondPeer));
        Assert.AreEqual((FirstPeer, FirstId), tcp.EstablishedPeer!.Value);
    }

    [TestMethod]
    public void ClosingPublishedOwnerRejectsSetupButRetainsLastCloseBookkeeping()
    {
        var owner = Common.Sk;
        var established = Establish(owner);
        var incomplete = Register(owner);
        var before = Find(FirstPeer);

        owner.BeginClose();
        Assert.IsFalse(owner.RecordEstablishedPeer(incomplete, FirstPeer, FirstId));
        owner.MainTCPRoutine(established, FirstPeer, true);

        Assert.IsTrue(Find(FirstPeer).Time < before.Time);
    }

    [TestMethod]
    [DataRow(false)]
    [DataRow(true)]
    public void ClosingOneParallelConnectionPreservesPeerUntilTheLastCloses(bool beginClose)
    {
        var owner = Common.Sk;
        var first = Establish(owner);
        var survivor = Establish(owner, isClient: false, peerName: FirstPeer.ToLowerInvariant());
        var before = Snapshot();
        if (beginClose)
        {
            owner.BeginClose();
        }

        owner.CompleteTcpConnection(first);

        CollectionAssert.AreEqual(before, Snapshot());
        Assert.AreEqual(SocketStatus.Connected, survivor.Status);
        CollectionAssert.AreEqual(new[] { survivor }, owner.TcpSockets);

        owner.CompleteTcpConnection(survivor);

        Assert.IsTrue(Find(FirstPeer).Time < before[0].Time);
        Assert.IsEmpty(owner.TcpSockets);
    }

    [TestMethod]
    public void IncompleteParallelConnectionDoesNotKeepClosedPeerAlive()
    {
        var owner = Common.Sk;
        var established = Establish(owner);
        var incomplete = Register(owner, status: SocketStatus.Connected);
        var before = Find(FirstPeer);

        owner.CompleteTcpConnection(established);

        Assert.IsTrue(Find(FirstPeer).Time < before.Time);
        CollectionAssert.AreEqual(new[] { incomplete }, owner.TcpSockets);
    }

    [TestMethod]
    [DataRow(false, false)]
    [DataRow(false, true)]
    [DataRow(true, false)]
    [DataRow(true, true)]
    public void OldGenerationCleanupDoesNotChangeReplacementPeerState(bool publishReplacement, bool beginClose)
    {
        var owner = Common.Sk;
        var old = Establish(owner);
        var replacement = new SocketStuff();
        var current = Establish(replacement);
        if (beginClose)
        {
            owner.BeginClose();
        }

        Common.Sk = publishReplacement ? replacement : null;
        var before = Snapshot();

        owner.CompleteTcpConnection(old);

        CollectionAssert.AreEqual(before, Snapshot());
        Assert.AreEqual(SocketStatus.Connected, current.Status);
        CollectionAssert.AreEqual(new[] { current }, replacement.TcpSockets);
    }

    [TestMethod]
    public void ReassignedPeerIdDoesNotDisconnectItsNewOwner()
    {
        var owner = Common.Sk;
        var tcp = Establish(owner);
        Assert.IsTrue(pool.TryUpdateMachineID(SecondPeer, FirstId, true));
        var before = Snapshot();

        owner.CompleteTcpConnection(tcp);

        CollectionAssert.AreEqual(before, Snapshot());
    }

    [TestMethod]
    public void RepeatedCleanupCannotDisconnectPeerAfterItsStateIsRefreshed()
    {
        var owner = Common.Sk;
        var tcp = Establish(owner);
        owner.CompleteTcpConnection(tcp);
        Assert.IsTrue(pool.TryUpdateMachineID(FirstPeer, FirstId, true));
        var before = Snapshot();

        owner.CompleteTcpConnection(tcp);
        Assert.IsFalse(owner.RecordEstablishedPeer(tcp, FirstPeer, FirstId));

        CollectionAssert.AreEqual(before, Snapshot());
    }

    [TestMethod]
    public async Task ParallelLastClosesCompleteWithoutLosingDisconnectBookkeeping()
    {
        var owner = Common.Sk;
        var first = Establish(owner);
        var second = Establish(owner, isClient: false);
        var before = Find(FirstPeer);

        await Task.WhenAll(
            Task.Run(() => owner.CompleteTcpConnection(first)),
            Task.Run(() => owner.CompleteTcpConnection(second))).WaitAsync(TimeSpan.FromSeconds(10));

        Assert.IsTrue(Find(FirstPeer).Time < before.Time);
        Assert.IsEmpty(owner.TcpSockets);
        Assert.IsTrue(first.CleanupCompleted);
        Assert.IsTrue(second.CleanupCompleted);
    }

    private static TcpSk Register(SocketStuff owner, SocketStatus status = SocketStatus.Connecting, bool isClient = true)
    {
        // Bookkeeping only: no sockets, network traffic, listeners, input or application startup.
        var tcp = new TcpSk(owner, isClient, null!, status, FirstPeer) { MachineId = (uint)FirstId };
        owner.TcpSockets.Add(tcp);
        return tcp;
    }

    private static TcpSk Establish(SocketStuff owner, bool isClient = true, string peerName = FirstPeer)
    {
        var tcp = Register(owner, isClient: isClient);
        Assert.IsTrue(owner.RecordEstablishedPeer(tcp, peerName, FirstId));
        return tcp;
    }

    private MachineInf Find(string name)
    {
        Assert.IsTrue(pool.TryFindMachineByName(name, out var peer));
        return peer;
    }

    private MachineInf[] Snapshot() => pool.ListAllMachines().ToArray();
}
