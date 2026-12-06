package com.acme.customers;

import jakarta.persistence.*;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.UUID;
import org.springframework.data.jpa.repository.JpaRepository;
import org.springframework.data.repository.NoRepositoryBean;

@MappedSuperclass
abstract class BaseEntity {
    @Id
    @GeneratedValue
    protected Long id;

    protected Instant createdAt;
}

@Entity(name = "Customer")
class Customer extends BaseEntity {
    private String emailAddress;

    @Column(name = "external_ref")
    private UUID externalRef;

    @Version
    private int version;
}

@NoRepositoryBean
interface BaseRepository<T, ID> extends JpaRepository<T, ID> {
    List<T> findByCreatedAtGreaterThan(Instant since);
}

public interface CustomerRepository extends BaseRepository<Customer, Long> {
    Optional<Customer> findByEmailAddress(String emailAddress);

    List<Customer> findByExternalRefIn(List<UUID> refs);

    // a page parameter's name is one QueryAPIGate keeps for paging
    List<Customer> findByVersion(int version);
}
