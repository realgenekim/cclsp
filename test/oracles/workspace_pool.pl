:- begin_tests(cclsp_workspace_pool).

% A worker is worker(Cwd, Lifecycle, Leases, Outstanding, LastUsed).
% Relational shadow of the lifecycle boundary, independent of TypeScript order.

nonresident(worker(_, Lifecycle, _, _, _)) :-
    member(Lifecycle, [cold, failed, stale]).

protected(worker(_, warming, _, _, _)).
protected(worker(_, _, Leases, _, _)) :- Leases > 0.
protected(worker(_, _, _, Outstanding, _)) :- Outstanding > 0.

evictable(worker(_, ready, 0, 0, _)).

cwd(worker(Cwd, _, _, _, _), Cwd).

partition_workers([], [], [], []).
partition_workers([Worker|Rest], Removed, Protected, Evictable) :-
    nonresident(Worker),
    partition_workers(Rest, Removed0, Protected, Evictable),
    Removed = [Worker|Removed0].
partition_workers([Worker|Rest], Removed, Protected, Evictable) :-
    \+ nonresident(Worker),
    protected(Worker),
    partition_workers(Rest, Removed, Protected0, Evictable),
    Protected = [Worker|Protected0].
partition_workers([Worker|Rest], Removed, Protected, Evictable) :-
    \+ nonresident(Worker),
    \+ protected(Worker),
    evictable(Worker),
    partition_workers(Rest, Removed, Protected, Evictable0),
    Evictable = [Worker|Evictable0].

test(stale_and_failed_release_capacity) :-
    Workers = [worker('/stale', stale, 0, 0, 10),
               worker('/failed', failed, 0, 0, 20),
               worker('/warming', warming, 0, 0, 30)],
    once(partition_workers(Workers, Removed, Protected, Evictable)),
    maplist(cwd, Removed, RemovedCwds),
    assertion(RemovedCwds == ['/stale', '/failed']),
    assertion(Protected == [worker('/warming', warming, 0, 0, 30)]),
    assertion(Evictable == []).

test(leased_worker_is_never_evictable, [fail]) :-
    evictable(worker('/leased', ready, 1, 0, 0)).

test(outstanding_worker_is_never_evictable, [fail]) :-
    evictable(worker('/outstanding', ready, 0, 1, 0)).

test(initializing_worker_is_never_evictable, [fail]) :-
    evictable(worker('/warming', warming, 0, 0, 0)).

test(ready_idle_worker_is_evictable) :-
    evictable(worker('/idle', ready, 0, 0, 0)).

:- end_tests(cclsp_workspace_pool).
