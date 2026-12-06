package com.acme.assets.domain;

import jakarta.persistence.*;
import java.math.BigDecimal;
import java.time.LocalDateTime;
import java.util.ArrayList;
import java.util.List;

/**
 * An asset someone owns - the table the load test's repository read.
 */
@Entity
@Table(name = "asset", indexes = {@Index(name = "idx_owner_deleted", columnList = "owner_id, is_deleted")})
public class Asset {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @Column(name = "asset_code", length = 40, nullable = false, unique = true)
    private String assetCode;

    private String name;

    // an explicit name still goes through Spring Boot's naming: serialNo is serial_no
    @Column(name = "serialNo")
    private String serialNumber;

    @ManyToOne(fetch = FetchType.LAZY)
    @JoinColumn(name = "owner_id")
    private Owner owner;

    @Enumerated(EnumType.STRING)
    @Column(length = 16)
    private AssetStatus status;

    @Column(nullable = false)
    private Boolean isDeleted = false;

    private LocalDateTime createdAt;

    @Column(precision = 10, scale = 2)
    private BigDecimal price;

    @Embedded
    @AttributeOverrides({
        @AttributeOverride(name = "city", column = @Column(name = "location_city")),
    })
    private Address location;

    @OneToMany(mappedBy = "asset", cascade = CascadeType.ALL)
    private List<Tag> tags = new ArrayList<>();

    @Transient
    private String display;

    private static final long serialVersionUID = 1L;

    protected Asset() {
    }

    public Asset(String assetCode, Owner owner) {
        this.assetCode = assetCode;
        this.owner = owner;
    }

    public Long getId() { return id; }

    public String getAssetCode() { return assetCode; }
}
